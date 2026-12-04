import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

// Маршрут тянет `@payload-config` (сборка конфига Payload — несколько секунд), поэтому
// импорт **на уровне файла**, а не внутри теста: иначе первый тест упирается в
// стандартный таймаут vitest (5 с) не из-за своей логики, а из-за загрузки модуля.
import { GET as mediaFileGET } from '@/app/api/media/file/[id]/route'
import { rateLimitReport } from '@/server/ugc/hooks/rateLimitReport'
import { applyContentReport } from '@/server/ugc/hooks/applyContentReport'
import { readQueueId } from '@/server/vk-import/queueId'
import { readPositiveInt } from '@/utilities/numbers'

/**
 * Промт КАРМАНА #1229 «Безопасное обслуживание»: **id из внешнего входа — по
 * канону проекта**.
 *
 * **Что было сломано (у каждой находки — причина, а не «на вкус»).**
 *
 *   1. **Медиа-прокси `/api/media/file/[id]` отдавал 500 на мусорный id.** id из
 *      пути уходил в базу **как есть** (строкой, без проверки). Payload проверяет
 *      формат id только на «это число и не `NaN» (`isValidID`) — а `1.5` этому
 *      правилу соответствует, поэтому дробный сегмент доезжал до Postgres:
 *      `where "media"."id" = $1` по колонке `serial` (`integer`) → «неверный
 *      синтаксис для типа integer: "1.5"» → **500 на публичном маршруте
 *      раздачи медиа**. Канон требует: «край = 400, а не 500».
 *   2. **Оба маршрута очереди VK-импорта дублировали гвард `Number(id)` +
 *      `Number.isFinite(...)`** — а `Number.isFinite(1.5)` истина, то есть
 *      дробный id так же проходил гвард и доезжал до БД → **500 вместо 400**.
 *      Две копии одного правила — значит правило могло разъехаться в любой.
 *   3. **Хук жалобы разбирал `targetId` через `Number(...)`** — а это не проверка
 *      числа: `Number(true) === 1`, `Number([5]) === 5`. Тело
 *      `{"targetType":"submission","targetId":true}` проходило гвард как «жалоба
 *      на публикацию #1», Payload принимал `true` как число (его `isNumber` —
 *      это `!Number.isNaN(Number(v))`, а `Number(true)` — 1, не `NaN`) и клал
 *      булево в numeric-колонку → «неверный синтаксис для типа numeric: "true"»
 *      → **500 на публичном анонимном маршруте**.
 *
 * **Замер (04.12, живая локальная БД, Payload 3.90.1 + Postgres 17):**
 *
 * ```
 * PG select media.id = $1 (1.5)      → THROW code=22P02 «неверный синтаксис для типа integer: "1.5"»
 * PG select media.id = $1 ("1.5")    → THROW code=22P02
 * PG select media.id = $1 (true)     → THROW code=22P02 «неверный синтаксис для типа integer: "true"»
 * PG insert content_reports target_id = true → THROW code=22P02 «неверный синтаксис для типа numeric: "true"»
 * PG insert content_reports target_id = 1.5  → OK (numeric дробное принимает — отсекать должен вход)
 * Payload findByID id="abc"          → NotFound 404 (Payload нечисловые строки отвергает сам)
 * Payload create content-reports targetId=true → THROW «Failed query: insert into "content_reports"…»
 * ```
 *
 * Тест проверяет **свойства** («край не проходит», «правило одно»), а не «файл
 * существует». Метод приёмки — **красный на откаченном фиксе**: откат каждой
 * правки по отдельности краснит **именно свой** тест.
 */

/** Источник файла — читаем как текст, чтобы проверить «правило объявлено один раз». */
const SRC = join(__dirname, '..', '..', 'src')
const sourceOf = (relativePath: string): string => readFileSync(join(SRC, relativePath), 'utf8')

/**
 * Только **код** файла — без комментариев.
 *
 * Нужно, чтобы утверждения вида «в коде больше нет `Number(id)`» проверяли
 * именно код, а не прозу: в комментариях эти строки остаются намеренно — там
 * записано, **что** было сломано и почему.
 */
const codeOf = (relativePath: string): string => {
  const text = sourceOf(relativePath)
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
        out += ch + (next ?? '')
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

/**
 * Поддельный `req` для хуков UGC: хук спрашивает у базы только «есть ли цель и
 * видима ли она» и «сколько жалоб на неё». Ответы здесь — «цель #5 видима, жалоб
 * нет», то есть happy path хука.
 */
const fakeReq = () =>
  ({
    headers: new Headers(),
    user: null,
    payload: {
      findByID: async () => ({ id: 5, status: 'visible' }),
      count: async () => ({ totalDocs: 0 }),
      update: async () => ({ id: 5 }),
    },
  }) as never

describe('Ф1 — медиа-прокси: мусорный id → 400, а не 500', () => {
  it('дробный id → 400 (и Postgres не спрашивается)', async () => {
    const res = await mediaFileGET(new Request('http://localhost/api/media/file/1.5'), {
      params: Promise.resolve({ id: '1.5' }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid id' })
  })

  it('не-число → 400', async () => {
    const res = await mediaFileGET(new Request('http://localhost/api/media/file/abc'), {
      params: Promise.resolve({ id: 'abc' }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid id' })
  })

  it('пустой id → 400 «Missing id» (прежний контракт)', async () => {
    const res = await mediaFileGET(new Request('http://localhost/api/media/file/'), {
      params: Promise.resolve({ id: '' }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Missing id' })
  })

  it('маршрут разбирает id общим правилом, а не «как придёт»', () => {
    const route = codeOf('app/api/media/file/[id]/route.ts')
    expect(route).toMatch(/readPositiveInt\(id\)/)
    // Строка из пути уходит в базу **числом** — «media.id = $1» с текстом нельзя.
    expect(route).not.toMatch(/findByIdOrNull<MediaDoc>\(payload, 'media', id\b/)
  })
})

describe('Ф2 — id записи очереди VK: одно правило на оба маршрута', () => {
  it('положительное целое проходит', () => {
    expect(readQueueId('12')).toBe(12)
    expect(readQueueId('1')).toBe(1)
  })

  it('дробное, ноль, отрицательное и не-число → null (в БД не доезжают)', () => {
    expect(readQueueId('1.5')).toBeNull()
    expect(readQueueId('0')).toBeNull()
    expect(readQueueId('-5')).toBeNull()
    expect(readQueueId('abc')).toBeNull()
    expect(readQueueId('')).toBeNull()
    expect(readQueueId(undefined)).toBeNull()
  })

  it('оба маршрута очереди берут общее правило — копий гварда не осталось', () => {
    const publish = codeOf('app/api/vk-import/queue/[id]/publish/route.ts')
    const discard = codeOf('app/api/vk-import/queue/[id]/discard/route.ts')
    for (const route of [publish, discard]) {
      expect(route).toMatch(/readQueueId\(id\)/)
      expect(route).not.toMatch(/Number\(id\)/)
      expect(route).not.toMatch(/Number\.isFinite\(queueId\)/)
      // Отказ прежний: тот же код и тот же текст.
      expect(route).toMatch(/\{ error: 'Invalid queue id' \}, \{ status: 400 \}/)
    }
  })
})

describe('Ф3 — жалоба: мусорный targetId → 400, а не 500', () => {
  it('targetId: true → 400 «Некорректная цель.»', async () => {
    await expect(
      rateLimitReport({
        data: { targetType: 'submission', targetId: true },
        operation: 'create',
        req: fakeReq(),
      } as never),
    ).rejects.toThrow('Некорректная цель.')
  })

  it('targetId: [5] → 400 (массив тоже был «приведён» к числу)', async () => {
    await expect(
      rateLimitReport({
        data: { targetType: 'submission', targetId: [5] },
        operation: 'create',
        req: fakeReq(),
      } as never),
    ).rejects.toThrow('Некорректная цель.')
  })

  it('ноль, отрицательное и дробное → 400 (прежнее поведение сохранено)', async () => {
    for (const targetId of [0, -5, 1.5]) {
      await expect(
        rateLimitReport({
          data: { targetType: 'submission', targetId },
          operation: 'create',
          req: fakeReq(),
        } as never),
      ).rejects.toThrow('Некорректная цель.')
    }
  })

  it('валидный id → жалоба принимается (счастливый путь прежний)', async () => {
    const data = await rateLimitReport({
      data: { targetType: 'submission', targetId: 5 },
      operation: 'create',
      req: fakeReq(),
    } as never)
    expect(data).toBeTruthy()
  })

  it('числовая строка → жалоба принимается (Payload такие значения приводит к числу)', async () => {
    const data = await rateLimitReport({
      data: { targetType: 'submission', targetId: '5' },
      operation: 'create',
      req: fakeReq(),
    } as never)
    expect(data).toBeTruthy()
  })
})

describe('Ф4 — авто-скрытие по порогу жалоб: то же правило id, поведение прежнее', () => {
  const fakeReqWithUpdates = () => {
    const updates: unknown[] = []
    const req = {
      headers: new Headers(),
      user: null,
      payload: {
        count: async () => ({ totalDocs: 5 }),
        findByID: async () => ({ id: 5, status: 'visible' }),
        update: async (args: unknown) => {
          updates.push(args)
          return { id: 5 }
        },
      },
    } as never
    return { req, updates }
  }

  it('валидная цель → авто-скрытие по порогу срабатывает (счастливый путь прежний)', async () => {
    const { req, updates } = fakeReqWithUpdates()
    await applyContentReport({
      doc: { targetType: 'submission', targetId: 5 },
      operation: 'create',
      req,
    } as never)
    expect(updates).toHaveLength(1)
  })

  it('не-id цель → авто-скрытия нет (тихо, как и раньше)', async () => {
    const { req, updates } = fakeReqWithUpdates()
    await applyContentReport({
      doc: { targetType: 'submission', targetId: 1.5 },
      operation: 'create',
      req,
    } as never)
    expect(updates).toHaveLength(0)
  })

  it('оба хука жалобы разбирают id одним правилом — копий не осталось', () => {
    const limit = codeOf('server/ugc/hooks/rateLimitReport.ts')
    const apply = codeOf('server/ugc/hooks/applyContentReport.ts')
    for (const hook of [limit, apply]) {
      expect(hook).toMatch(/readPositiveInt\(/)
      expect(hook).not.toMatch(/Number\(doc\?\.targetId\)/)
      expect(hook).not.toMatch(/Number\(data\.targetId\)/)
    }
  })
})

describe('Ф5 — канон разбора id: один общий помощник на проект', () => {
  it('readPositiveInt: положительное целое — и только оно', () => {
    expect(readPositiveInt(12)).toBe(12)
    expect(readPositiveInt('12')).toBe(12)
    expect(readPositiveInt(0)).toBeNull()
    expect(readPositiveInt(-5)).toBeNull()
    expect(readPositiveInt(1.5)).toBeNull()
    expect(readPositiveInt(true)).toBeNull()
    expect(readPositiveInt([5])).toBeNull()
    expect(readPositiveInt(null)).toBeNull()
    expect(readPositiveInt(undefined)).toBeNull()
    expect(readPositiveInt(Number.NaN)).toBeNull()
    expect(readPositiveInt(Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('правило «край = 400, а не 500» записано в линзе проекта', () => {
    const state = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'PROJECT_STATE.md'), 'utf8')
    expect(state).toContain('край = 400, а не 500')
  })
})
