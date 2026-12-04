import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #1185 — «безопасное обслуживание». Контур заявок:
 * **границы входа и отказы — по канону проекта, правила — в одном месте.**
 *
 * **Что было сломано (у каждой находки — причина).**
 *
 *   1. **id связей разбирались не тем правилом.** В маршруте стоял
 *      `readFiniteNumber` («любое конечное число») там, где канон проекта
 *      требует `readPositiveInt` («положительное целое»). `0`, `-3`, `1.5`
 *      доезжали до БД как relationship-id → нарушение внешнего ключа → 500.
 *   2. **«Значение есть, но это не id» — молча выбрасывалось.** Заявка
 *      создавалась без связи, а для товара — ещё и без строки «Товар #N»: то
 *      есть оператор получал заявку «просто так» и не узнавал, что клиент
 *      прислал мусор.
 *   3. **Несуществующая связь — 500.** Payload проверяет формат id
 *      (`isValidID`), но не существование записи: дальше срабатывал внешний
 *      ключ. «Нет такого проекта» — это край (400), а не сбой.
 *   4. **Количество гостей принимало дробное и отрицательное** → мусор в
 *      колонке `numeric` («количество людей» = 2,5 или −5).
 *   5. **Отказ Payload доходил как 500.** Local API бросает `ValidationError`
 *      (400) и `APIError` (429 из хука коллекции) прямо в маршрут; REST-обвязка
 *      Payload такие коды переводит, а локальный вызов — нет.
 *   6. **Два вида ответа на отказ**: `{ error }` у лимита против
 *      `{ errors: [...] }` у валидации. Сайт читает только `errors`, поэтому
 *      посетитель при лимите видел «HTTP 429» вместо нормального текста.
 *   7. **Списки `type`/`source` были написаны дважды** — в маршруте и в
 *      коллекции; разойтись они могут тихо (новый тип в коллекции — маршрут
 *      его отвергает).
 *
 * Тест проверяет **свойства** («край = 400, а не 500», «правило одно»), а не
 * «файл существует».
 */

const mocks = vi.hoisted(() => ({
  create: vi.fn(async (_args: { collection?: string; data?: Record<string, unknown> }) => ({ id: 42 })),
  findByID: vi.fn(async (_args: { collection?: string; id?: number }) => ({ id: 1 })),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  getPayload: vi.fn(async () => ({
    create: mocks.create,
    findByID: mocks.findByID,
    logger: mocks.logger,
  })),
  // APIError нужен `server/ugc/ugc.ts` и коллекции `bookings`.
  APIError: class APIError extends Error {
    status: number
    data: unknown
    constructor(message: string, status = 500, data: unknown = null) {
      super(message)
      this.name = 'APIError'
      this.status = status
      this.data = data
    }
  },
}))

const SRC = join(__dirname, '..', '..', 'src')

const walk = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...walk(full))
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full)
  }
  return found
}

const sourceOf = (path: string) => readFileSync(join(SRC, path), 'utf8')

const SRC_FILES = walk(SRC)

/** Файлы проекта, где встречается данный литерал. */
const filesWithLiteral = (literal: string): string[] =>
  SRC_FILES.filter((file) => readFileSync(file, 'utf8').includes(literal))
    .map((file) => relativePath(SRC, file).split(/[\\/]/).join('/'))
    .sort()

/** Каждый вызов — свой адрес, чтобы лимит частоты не мешал проверкам. */
let ipCounter = 0
const nextIp = () => `203.0.113.${(ipCounter++ % 250) + 1}`

const post = async (body: unknown, headers: Record<string, string> = {}) => {
  const { POST } = await import('@/app/api/bookings/route')
  const request = {
    headers: new Headers({ 'x-real-ip': nextIp(), ...headers }),
    json: async () => body,
  } as unknown as Request
  return POST(request)
}

const validBody = (extra: Record<string, unknown> = {}) => ({
  customerName: 'Иван',
  phone: '+7 900 000-00-00',
  type: 'service',
  ...extra,
})

/** Ошибка Payload: `status` — код, `data.errors` — перечень полей. */
const payloadError = (status: number, message: string, errors?: unknown[]) =>
  Object.assign(new Error(message), {
    status,
    data: errors ? { errors } : null,
  })

beforeEach(() => {
  mocks.create.mockReset()
  mocks.create.mockResolvedValue({ id: 42 })
  mocks.findByID.mockReset()
  mocks.findByID.mockResolvedValue({ id: 1 })
})

afterEach(() => {
  mocks.create.mockReset()
  mocks.findByID.mockReset()
})

// ---------------------------------------------------------------------------
// Ф1. id связи — положительное целое (канон проекта), край = 400, а не 500
// ---------------------------------------------------------------------------

describe('Ф1: id связи разбирается по правилу «положительное целое»', () => {
  it.each([
    { label: 'ноль', value: 0 },
    { label: 'отрицательное число', value: -3 },
    { label: 'дробное число', value: 1.5 },
    { label: 'булево', value: true },
    { label: 'нечисловая строка', value: 'abc' },
    { label: 'объект', value: { id: 7 } },
  ])('негодный id ($label) → 400, заявка не создаётся', async ({ value }) => {
    const res = await post(validBody({ project: value }))

    expect(res.status).toBe(400)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('числовой id проекта принимается (контракт прежний)', async () => {
    const res = await post(validBody({ project: 7 }))

    expect(res.status).toBe(200)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.create.mock.calls[0][0].data?.project).toBe(7)
  })

  it('строковый id проекта принимается (контракт прежний)', async () => {
    const res = await post(validBody({ project: '7' }))

    expect(res.status).toBe(200)
    expect(mocks.create.mock.calls[0][0].data?.project).toBe(7)
  })

  it('пустое значение — «связи нет», а не ошибка', async () => {
    const res = await post(validBody({ project: '' }))

    expect(res.status).toBe(200)
    expect(mocks.create.mock.calls[0][0].data?.project).toBeUndefined()
  })

  it('в id связи не попадает ничего, кроме числа или числовой строки', () => {
    // `readPositiveInt` — общий хелпер проекта; в маршруте не должно быть
    // своей копии разбора id (раньше стоял локальный `toNumber` поверх
    // `readFiniteNumber` — «любое конечное число»).
    const route = sourceOf('app/api/bookings/route.ts')
    expect(route).toContain('readPositiveInt')
    expect(route).not.toContain('const toNumber')
  })
})

// ---------------------------------------------------------------------------
// Ф2. «Значение есть, но это не id» — не молча
// ---------------------------------------------------------------------------

describe('Ф2: битый productId не теряется молча', () => {
  it('битый productId → 400 (а не заявка без товара)', async () => {
    const res = await post(validBody({ productId: 'abc' }))

    expect(res.status).toBe(400)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('корректный productId → строка «Товар #N» в заметках', async () => {
    const res = await post(validBody({ productId: 7 }))

    expect(res.status).toBe(200)
    expect(mocks.create.mock.calls[0][0].data?.notes).toBe('Товар #7')
  })

  it('без productId заметки остаются прежними', async () => {
    const res = await post(validBody({ notes: 'Хочу на субботу' }))

    expect(res.status).toBe(200)
    expect(mocks.create.mock.calls[0][0].data?.notes).toBe('Хочу на субботу')
  })
})

// ---------------------------------------------------------------------------
// Ф3. Несуществующая связь — край (400), а не нарушение внешнего ключа (500)
// ---------------------------------------------------------------------------

describe('Ф3: связь должна существовать', () => {
  it('несуществующий проект → 400, заявка не создаётся', async () => {
    mocks.findByID.mockRejectedValueOnce(payloadError(404, 'Not found'))

    const res = await post(validBody({ project: 999 }))

    expect(res.status).toBe(400)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('сбой хранилища при проверке связи не выглядит как «нет такого проекта»', async () => {
    mocks.findByID.mockRejectedValueOnce(new Error('pool timeout'))

    await expect(post(validBody({ project: 999 }))).rejects.toThrow(/pool timeout/)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('проверка идёт по карте «поле → коллекция», а не списком в коде', () => {
    expect(sourceOf('server/booking/bookingRules.ts')).toContain('BOOKING_RELATIONS')
    expect(sourceOf('app/api/bookings/route.ts')).toContain('BOOKING_RELATIONS')
  })
})

// ---------------------------------------------------------------------------
// Ф4. Количество гостей — целое неотрицательное
// ---------------------------------------------------------------------------

describe('Ф4: количество гостей — целое неотрицательное', () => {
  it.each([
    { label: 'дробное', value: 2.5 },
    { label: 'отрицательное', value: -5 },
  ])('негодное число гостей ($label) → 400', async ({ value }) => {
    const res = await post(validBody({ guests: value }))

    expect(res.status).toBe(400)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('нечисловые гости → 400 (а не «гостей нет»)', async () => {
    const res = await post(validBody({ guests: 'много' }))

    expect(res.status).toBe(400)
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('строка-число принимается (контракт прежний)', async () => {
    const res = await post(validBody({ guests: '3' }))

    expect(res.status).toBe(200)
    expect(mocks.create.mock.calls[0][0].data?.guests).toBe(3)
  })

  it('без гостей поле остаётся пустым', async () => {
    const res = await post(validBody())

    expect(res.status).toBe(200)
    expect(mocks.create.mock.calls[0][0].data?.guests).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Ф5. Отказ Payload не должен доходить как 500
// ---------------------------------------------------------------------------

describe('Ф5: отказ Payload доходит с его кодом, а не как 500', () => {
  it('ошибка валидации Payload (например, email) → 400 с текстом', async () => {
    mocks.create.mockRejectedValueOnce(
      payloadError(400, 'The following field is invalid: email', [
        { path: 'email', message: 'Please enter a valid email address.' },
      ]),
    )

    const res = await post(validBody({ email: 'не-почта' }))

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.errors).toContain('email: Please enter a valid email address.')
  })

  it('лимит из хука коллекции → 429, а не 500', async () => {
    mocks.create.mockRejectedValueOnce(
      payloadError(429, 'Слишком много заявок с этого адреса. Попробуйте позже.'),
    )

    const res = await post(validBody())

    expect(res.status).toBe(429)
    const body = await res.json()
    expect(body.errors).toContain('Слишком много заявок с этого адреса. Попробуйте позже.')
  })

  it('сбой сервера не маскируется под «край»', async () => {
    mocks.create.mockRejectedValueOnce(new Error('db down'))

    await expect(post(validBody())).rejects.toThrow(/db down/)
  })
})

// ---------------------------------------------------------------------------
// Ф6. Отказ маршрута — один вид ответа
// ---------------------------------------------------------------------------

describe('Ф6: отказ маршрута — один вид ответа', () => {
  it('лимит частоты отдаёт errors[], а не error', async () => {
    const ip = '198.51.100.7'
    let last: Response | undefined

    for (let i = 0; i < 21; i++) {
      last = await post({ customerName: '', phone: '' }, { 'x-real-ip': ip })
    }

    expect(last?.status).toBe(429)
    const body = await last!.json()
    expect(Array.isArray(body.errors)).toBe(true)
    expect(body.errors[0]).toContain('Слишком много заявок')
    expect(body.error).toBeUndefined()
  })

  it('все отказы маршрута отдают список errors[]', async () => {
    const cases: Array<[string, unknown]> = [
      ['битое тело', 'не-объект'],
      ['пустое имя', { customerName: '', phone: '+7', type: 'service' }],
      ['мусорный id', validBody({ project: 0 })],
    ]

    for (const [label, body] of cases) {
      const res = await post(body)
      expect(res.status, label).toBe(400)
      const payload = await res.json()
      expect(Array.isArray(payload.errors), label).toBe(true)
      expect(payload.error, label).toBeUndefined()
    }
  })
})

// ---------------------------------------------------------------------------
// Ф7. Правила type/source — в одном месте
// ---------------------------------------------------------------------------

describe('Ф7: правила type/source — одно место', () => {
  it('списки живут ровно в одном файле проекта', () => {
    expect(filesWithLiteral("'event', 'service', 'stay', 'tour', 'other'")).toEqual([
      'server/booking/bookingRules.ts',
    ])
    expect(filesWithLiteral("'phone', 'website', 'other', 'vk', 'telegram'")).toEqual([
      'server/booking/bookingRules.ts',
    ])
  })

  it('маршрут и коллекция берут списки из общего правила', () => {
    expect(sourceOf('app/api/bookings/route.ts')).toContain('BOOKING_TYPES')
    expect(sourceOf('collections/Bookings/index.ts')).toContain('BOOKING_TYPES')
    expect(sourceOf('collections/Bookings/index.ts')).toContain('BOOKING_SOURCES')
  })

  it('набор значений в коллекции совпадает с правилом', async () => {
    const { BOOKING_TYPES, BOOKING_SOURCES } = await import('@/server/booking/bookingRules')
    const { Bookings } = await import('@/collections/Bookings')
    const fields = Bookings.fields as Array<{ name?: string; options?: unknown }>

    expect(fields.find((field) => field.name === 'type')?.options).toEqual([...BOOKING_TYPES])
    expect(fields.find((field) => field.name === 'source')?.options).toEqual([...BOOKING_SOURCES])
  })

  it('маршрут принимает ровно те типы, что и правило', async () => {
    const { BOOKING_TYPES } = await import('@/server/booking/bookingRules')

    for (const type of BOOKING_TYPES) {
      const res = await post(validBody({ type }))
      expect(res.status, `тип ${type}`).toBe(200)
    }

    const res = await post(validBody({ type: 'неизвестный' }))
    expect(res.status).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// Ф8. Счастливый путь прежний
// ---------------------------------------------------------------------------

describe('Ф8: заявка создаётся как прежде', () => {
  it('поля записи прежние', async () => {
    const res = await post(
      validBody({ email: 'ivan@example.com', notes: 'Хочу на субботу', guests: 2 }),
    )

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 42 })

    const data = mocks.create.mock.calls[0][0].data
    expect(data).toMatchObject({
      customerName: 'Иван',
      phone: '+7 900 000-00-00',
      type: 'service',
      email: 'ivan@example.com',
      notes: 'Хочу на субботу',
      guests: 2,
      source: 'website',
      status: 'new',
    })
  })

  it('неизвестный источник остаётся дефолтом (прежнее поведение)', async () => {
    const res = await post(validBody({ source: 'неизвестный' }))

    expect(res.status).toBe(200)
    expect(mocks.create.mock.calls[0][0].data?.source).toBe('website')
  })
})
