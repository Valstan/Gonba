import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #1280 — «безопасное обслуживание». Контур «Народной ленты» (UGC):
 * числа из тела публикации разбираются по канону; секреты Object Storage читаются
 * по требованию.
 *
 * **Класс дефекта — «приведение типа подменяет проверку» и «секрет прочитан на
 * импорте».**
 *
 * 1. **Булево в числовом поле → 500 на публичном анонимном маршруте.**
 *    `validateMediaDescriptor` считал размер как `Number(d.bytes)` — а это
 *    **приведение типа, а не проверка значения**: `Number(true) === 1`,
 *    `Number([5]) === 5`. То есть тело `{"kind":"photo","objectKey":"…",
 *    "mime":"image/jpeg","bytes":true}` проходило гвард «файл не больше лимита»
 *    как «файл в 1 байт» — и **настоящее** значение (`true`) уходило в
 *    numeric-колонку.
 *
 *    **Замер 05.12 на живой локальной БД (Postgres 17):**
 *    `INSERT … (numeric) VALUES (true)` → `22P02 «неверный синтаксис для типа
 *    numeric: "true"»`; `(false)` — то же; `1.5` и `'1.5'` — OK.
 *    Payload такую проверку **не спасает**: его `isNumber` — это
 *    `!Number.isNaN(Number(v))`, то есть булево проходит и его проверку, а
 *    `parseFloat(true)` — `NaN`, а `NaN` не проходит проверку `min`
 *    (`NaN < 0` — ложь). Ровно тот же класс, что закрыт в #1229 для `targetId`
 *    жалобы.
 *
 *    Маршрут **публичный и анонимный**: `Submissions.access.create = anyone`,
 *    `POST /api/submissions`.
 *
 * 2. **Секреты S3 читались на импорте.** `server/ugc/s3.ts` держал
 *    `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` в `const` верхнего уровня, а
 *    комната КАРМАНА наполняет `process.env` **после** загрузки модулей
 *    (`instrumentation.ts` → `bootstrapSecretsFromVault`), и модуль при этом
 *    закеширован. Итог: `isS3Configured()` возвращал `false` **навсегда** — до
 *    перезапуска процесса, — и `/api/ugc/sign-upload` отдавал 503 «Хранилище
 *    медиа пока не настроено», то есть сообщение уводило в настройки, а не в
 *    тайминг. Плюс кэш `S3Client` был **один на всё время жизни процесса**:
 *    после ротации кредов клиент продолжал работать со старыми.
 *
 * **Приёмка — красный на откаченном фиксе:** откат каждой правки по отдельности
 * краснит **именно свой** тест.
 */

/* ─────────────────────────── вспомогательное ─────────────────────────── */

const SRC = join(__dirname, '..', '..', 'src')

const read = (file: string) => readFileSync(file, 'utf8')

/**
 * Только **код** файла — без комментариев.
 *
 * Нужно, чтобы утверждения вида «в коде больше нет `Number(d.bytes)`» проверяли
 * именно код, а не прозу: в докстрингах объясняется, **что** было сломано, —
 * и это выглядело бы как нарушение. Комментарий — не правило; правило — то, что
 * исполняется.
 */
const codeOf = (relativePath: string): string => {
  const text = read(join(SRC, relativePath))
  let out = ''
  let i = 0
  let inLine = false
  let inBlock = false
  let quote: string | null = null
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (ch === '\n') {
        inLine = false
        out += ch
      }
      i += 1
      continue
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (quote) {
      if (ch === '\\') {
        out += ch
        out += next ?? ''
        i += 2
        continue
      }
      if (ch === quote) quote = null
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      inLine = true
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      inBlock = true
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** Поддельный `req` для хука публикации: хук спрашивает только про IP-лимит. */
let ipCounter = 0
const fakeReq = () => {
  // **Свой IP на каждый вызов.** Хук сначала берёт токен из корзины rate-limit
  // (15 публикаций на 15 минут на IP), и без разных IP тесты упирались бы в
  // 429 раньше, чем проверяли бы разбор чисел.
  ipCounter += 1
  return {
    headers: new Headers({ 'x-real-ip': `10.128.0.${ipCounter}` }),
    user: null,
  } as never
}

/**
 * Ошибка от хука.
 *
 * Хук `rateLimitSubmission` **синхронный** (не `async`), то есть бросает
 * `APIError` прямо в вызывающем коде, а не возвращает отклонённый промис.
 * Поэтому ловим оба вида: и синхронный throw, и отклонённый промис.
 */
const catchApiError = async (fn: () => unknown): Promise<Error> => {
  try {
    await fn()
  } catch (error) {
    return error as Error
  }
  throw new Error('ожидалась ошибка, а её не было')
}

/** Валидный дескриптор публикации — всё, кроме проверяемых полей. */
const validDescriptor = (over: Record<string, unknown> = {}) => ({
  kind: 'photo',
  objectKey: 'media/lenta/202612/11111111-2222-4333-8444-555555555555.jpg',
  mime: 'image/jpeg',
  bytes: 1024,
  ...over,
})

/* ─────────── 1. числа из тела публикации разбираются по канону ─────────── */

describe('#1280 — числа из тела публикации: край = 400, а не 500', () => {
  it('bytes: true → 413 (размер не число), а не молчаливая запись булева в numeric', async () => {
    const { rateLimitSubmission } = await import('@/server/ugc/hooks/rateLimitSubmission')

    const error = await catchApiError(() =>
      rateLimitSubmission({
        data: validDescriptor({ bytes: true }) as never,
        operation: 'create',
        req: fakeReq(),
      } as never),
    )

    expect(error.message).toBe('Файл слишком большой (максимум 12 МБ, обложка).')
  })

  it('bytes: [5] → 413 (массив тоже «приводится» к числу)', async () => {
    const { rateLimitSubmission } = await import('@/server/ugc/hooks/rateLimitSubmission')

    const error = await catchApiError(() =>
      rateLimitSubmission({
        data: validDescriptor({ bytes: [5] }) as never,
        operation: 'create',
        req: fakeReq(),
      } as never),
    )

    expect(error.message).toBe('Файл слишком большой (максимум 12 МБ, обложка).')
  })

  it('width/height/durationSec: true → 400 «Некорректное значение поля …»', async () => {
    const { rateLimitSubmission } = await import('@/server/ugc/hooks/rateLimitSubmission')

    for (const field of ['width', 'height', 'durationSec'] as const) {
      const error = await catchApiError(() =>
        rateLimitSubmission({
          data: validDescriptor({ [field]: true }) as never,
          operation: 'create',
          req: fakeReq(),
        } as never),
      )

      expect(error.message).toBe(`Некорректное значение поля ${field} (обложка).`)
    }
  })

  it('width/height/durationSec: массив → 400 (тот же класс)', async () => {
    const { rateLimitSubmission } = await import('@/server/ugc/hooks/rateLimitSubmission')

    const error = await catchApiError(() =>
      rateLimitSubmission({
        data: validDescriptor({ width: [5] }) as never,
        operation: 'create',
        req: fakeReq(),
      } as never),
    )

    expect(error.message).toBe('Некорректное значение поля width (обложка).')
  })

  it('валидные числа принимаются — счастливый путь прежний', async () => {
    const { rateLimitSubmission } = await import('@/server/ugc/hooks/rateLimitSubmission')

    const data = await rateLimitSubmission({
      data: validDescriptor({ bytes: 2048, width: 800, height: 600 }) as never,
      operation: 'create',
      req: fakeReq(),
    } as never)

    expect(data).toBeTruthy()
    expect((data as Record<string, unknown>).bytes).toBe(2048)
  })

  it('размер приводится к ЧИСЛУ: в колонку уходит число, а не исходный мусор', async () => {
    const { rateLimitSubmission } = await import('@/server/ugc/hooks/rateLimitSubmission')

    // Payload сам приводит числовую строку к числу (`parseFloat`), но булево и
    // массив **не** приводит — именно они доезжали до numeric-колонки как есть.
    const data = await rateLimitSubmission({
      data: validDescriptor({ bytes: '2048' }) as never,
      operation: 'create',
      req: fakeReq(),
    } as never)

    expect((data as Record<string, unknown>).bytes).toBe(2048)
    expect(typeof (data as Record<string, unknown>).bytes).toBe('number')
  })

  it('отсутствующие width/height/durationSec — норма (поле просто не задано)', async () => {
    const { rateLimitSubmission } = await import('@/server/ugc/hooks/rateLimitSubmission')

    const data = await rateLimitSubmission({
      data: validDescriptor() as never,
      operation: 'create',
      req: fakeReq(),
    } as never)

    expect((data as Record<string, unknown>).width).toBeUndefined()
  })

  it('разбор идёт общим правилом, а не копией `Number(...)`', () => {
    const hook = codeOf('server/ugc/hooks/rateLimitSubmission.ts')

    expect(hook).toMatch(/readFiniteNumber\(d\.bytes\)/)
    // `Number(d.bytes)` в **коде** — это копия правила; в комментариях (их
    // срезает `codeOf`) упоминание остаётся намеренно — там записано, что
    // было сломано.
    //
    // `(?<![A-Za-z])` — обязателен: без него отрицание срабатывало бы на
    // **собственную** правильную форму `readFiniteNumber(...)`, где «Number» —
    // хвост имени общего хелпера.
    expect(hook).not.toMatch(/(?<![A-Za-z])Number\(d\.bytes\)/)
    expect(hook).not.toMatch(/(?<![A-Za-z])Number\(d\[field\]\)/)
    // Ширина/высота/длительность — тоже через канон, а не «как придёт».
    expect(hook).toMatch(/readFiniteNumber\(d\[field\]\)/)
  })
})

/* ─────────── 2. секреты S3 читаются по требованию ─────────── */

describe('#1280 — секреты Object Storage читаются по требованию', () => {
  const ENV_KEYS = [
    'S3_ENDPOINT',
    'S3_REGION',
    'S3_BUCKET',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_PUBLIC_BASE_URL',
  ] as const

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key]
    vi.resetModules()
  })

  it('креды не захватываются в константу на импорте', () => {
    const s3 = codeOf('server/ugc/s3.ts')

    // Именно **модульный уровень** (const в колонке 0): локальная переменная
    // внутри функции читается по требованию и модуль не «запекает» значение.
    // Поэтому в регулярке нет `\s*` после перевода строки — иначе она ловила бы
    // и локальные `const` внутри функции чтения конфигурации.
    for (const key of ENV_KEYS) {
      expect(s3).not.toMatch(
        new RegExp(`(?:^|\\n)(?:export\\s+)?const\\s+\\w+\\s*=\\s*process\\.env\\.${key}`),
      )
    }
  })

  it('появление кредов видно сразу — без перезапуска процесса', async () => {
    delete process.env.S3_ACCESS_KEY_ID
    delete process.env.S3_SECRET_ACCESS_KEY
    delete process.env.S3_BUCKET
    const { isS3Configured } = await import('@/server/ugc/s3')

    expect(isS3Configured()).toBe(false)

    process.env.S3_BUCKET = 'mybucket'
    process.env.S3_ACCESS_KEY_ID = 'AKID'
    process.env.S3_SECRET_ACCESS_KEY = 'secret'

    expect(isS3Configured()).toBe(true)
  })

  it('смена кредов видна без перезапуска — клиент пересобирается', async () => {
    process.env.S3_BUCKET = 'mybucket'
    process.env.S3_ACCESS_KEY_ID = 'AKID_FIRST'
    process.env.S3_SECRET_ACCESS_KEY = 'secret-first'
    const { presignUpload } = await import('@/server/ugc/s3')

    const first = await presignUpload('media/lenta/202612/abc.jpg', 'image/jpeg')
    expect(first).toContain('AKID_FIRST')

    // Ротация кредов: раньше кэш клиента был один на всё время жизни процесса,
    // и presign продолжал подписывать **старыми** ключами.
    process.env.S3_ACCESS_KEY_ID = 'AKID_SECOND'
    process.env.S3_SECRET_ACCESS_KEY = 'secret-second'
    const { presignUpload: presignAfterRotation } = await import('@/server/ugc/s3')

    const second = await presignAfterRotation('media/lenta/202612/abc.jpg', 'image/jpeg')
    expect(second).toContain('AKID_SECOND')
    expect(second).not.toContain('AKID_FIRST')
  })

  it('публичный URL строится по текущему бакету, а не по закешированному', async () => {
    process.env.S3_BUCKET = 'bucket-one'
    const { publicUrl } = await import('@/server/ugc/s3')

    expect(publicUrl('media/lenta/202612/abc.jpg')).toContain('bucket-one')

    process.env.S3_BUCKET = 'bucket-two'
    const { publicUrl: publicUrlAfter } = await import('@/server/ugc/s3')

    expect(publicUrlAfter('media/lenta/202612/abc.jpg')).toContain('bucket-two')
  })
})
