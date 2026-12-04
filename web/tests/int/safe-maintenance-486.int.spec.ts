import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { validateBookingInput } from '@/server/booking/validateBooking'

/**
 * Промт КАРМАНА #486 — «безопасное обслуживание».
 *
 * Закреплён один контур: **тихая потеря на границе сбоя**. Четыре дефекта,
 * каждый подтверждён замером (исходники Payload 3.90.1 + мок `payload`), а не
 * «на глаз»:
 *
 *   1. **Журнал источника VK обнулялся при сбое до выбора поста.** Журнал
 *      источника — единственное место, где видно историю прогонов, и он же
 *      служит счётчиком попыток импорта (`poisonedVkPostIds` считает ошибки по
 *      журналу). Значение наполнялось уже ПОСЛЕ вызова VK-шлюза, а `catch`
 *      читал его раньше: недоступный шлюз (протухший токен — самое частое) при
 *     водил к записи `syncLog` из ОДНОЙ строки, то есть вся история источника
 *      исчезала вместе со счётчиком попыток.
 *   2. **Причина неудачной загрузки фото глоталась молча.** `catch { return null }`
 *      и `if (!res.ok) return null` отдавали «фото нет» без единого слова: пост
 *      уходил в публикацию без картинки, и отличить «фото не было» от «фото не
 *      скачалось» было невозможно.
 *   3. **Дата заявки проверялась `Date.parse`.** `Date.parse('2026-02-30')` —
 *      не ошибка: JS молча перекатывает её на 2 марта. Проверка проходила, а
 *      строка уходила в `timestamp with time zone` как есть, и Postgres отвечал
 *      «значение поля типа date/time вне диапазона» — **500 там, где должен
 *      быть 400**. Ровно эту ловушку уже убрали для `?since=`.
 *   4. **Число заявки разбиралось локальной копией.** Копия проверяла строковую
 *      ветку только на `Number.isNaN`, а `Number('1e999')` — это `Infinity`, и
 *      `Infinity` — не `NaN`. Payload такие значения не отсекает
 *      (`isNumber`/`isValidID` смотрят на `!Number.isNaN`), и они доезжали до
 *      базы. В тексте заявки это видно без базы: `productId: '1e999'` давал
 *      notes «Товар #Infinity».
 *
 * Проверка на старом коде: `git stash push -u -- web/src` → этот файл падает
 * (см. приёмку в разборе `docs/mind/runs/2026-12-01-karman-486-safe-maintenance.md`).
 */

/* ─────────────────────────── моки ─────────────────────────── */

type UpdateArgs = {
  collection?: string
  id?: number | string
  data?: Record<string, unknown>
}

type CreateArgs = {
  collection?: string
  data?: Record<string, unknown>
}

/**
 * Модуль читает `SARAFAN_GATEWAY_KEY` при загрузке, и `isGatewayConfigured()`
 * смотрит именно на загруженное значение. Убираем переменную ДО импорта —
 * тогда `fetchVkPosts` честно падает «ключ не задан», то есть воспроизводится
 * ровно тот сбой «до выбора поста», который и обнулял журнал.
 */
vi.hoisted(() => {
  delete process.env.SARAFAN_GATEWAY_KEY
})

const { updates, creates, warnings } = vi.hoisted(() => ({
  updates: [] as UpdateArgs[],
  creates: [] as CreateArgs[],
  warnings: [] as string[],
}))

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  getPayload: async () => ({
    find: async () => ({ docs: [], totalDocs: 0, totalPages: 1 }),
    findByID: async () => null,
    create: async (args: CreateArgs) => {
      creates.push(args)
      return { id: 1 }
    },
    update: async (args: UpdateArgs) => {
      updates.push(args)
      return { id: args.id ?? 1 }
    },
    auth: async () => ({ user: null }),
    logger: {
      error: () => {},
      info: () => {},
      warn: (message: unknown) => {
        warnings.push(String(message))
      },
    },
  }),
}))

/** Источник с уже накопленным журналом — как в бою, после нескольких прогонов. */
const SOURCE_DOC = {
  id: 1,
  isEnabled: true,
  groupId: 229392127,
  communityUrl: 'https://vk.com/club229392127',
  projectSlug: 'vyatskaya-lepota',
  sectionSlug: 'vyatskaya-lepota-malmyzh',
  postType: 'news',
  syncIntervalHours: 3,
  lastSyncedPostId: 0,
  lastSyncAt: null,
  syncLog: [
    { timestamp: '2026-11-30T10:00:00.000Z', status: 'error', message: 'шлюз недоступен', postId: null },
    { timestamp: '2026-11-30T13:00:00.000Z', status: 'no-new-posts', message: 'Нет постов', postId: null },
    { timestamp: '2026-11-30T16:00:00.000Z', status: 'error', message: 'шлюз недоступен', postId: 41 },
  ],
}

const logger = {
  error: () => {},
  info: () => {},
  warn: (message: unknown) => {
    warnings.push(String(message))
  },
}

/** Мок Payload для прямых вызовов серверных функций. */
const payloadMock = (overrides: Record<string, unknown> = {}) =>
  ({
    find: async () => ({ docs: [], totalDocs: 0, totalPages: 1 }),
    findByID: async () => SOURCE_DOC,
    create: async (args: CreateArgs) => {
      creates.push(args)
      return { id: 1 }
    },
    update: async (args: UpdateArgs) => {
      updates.push(args)
      return { id: args.id ?? 1 }
    },
    logger,
    ...overrides,
  }) as never

const jsonRequest = (url: string, body: unknown) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

beforeEach(() => {
  updates.length = 0
  creates.length = 0
  warnings.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/* ─────────────── 1. журнал источника VK не обнуляется ─────────────── */

describe('журнал источника VK: сбой не стирает историю', () => {
  it('запись об ошибке ДОПИСЫВАЕТСЯ к журналу, а не заменяет его', async () => {
    const { syncVkSource } = await import('@/server/integrations/vk-auto-sync')

    // Шлюз не настроен → прогон падает ДО выбора поста (самый частый сбой:
    // протухший VK-токен). Именно этот путь раньше обнулял журнал.
    const result = await syncVkSource(payloadMock(), 1)

    expect(result.status).toBe('error')

    const write = updates.at(-1)
    expect(write).toBeDefined()
    expect(write?.collection).toBe('vk-auto-sync')

    const syncLog = write?.data?.syncLog as Array<{ message?: string; status?: string }>
    // Прежние три записи на месте + новая запись об ошибке.
    expect(syncLog).toHaveLength(4)
    expect(syncLog[0].status).toBe('error')
    expect(syncLog.slice(1).map((entry) => entry.message)).toEqual([
      'шлюз недоступен',
      'Нет постов',
      'шлюз недоступен',
    ])
  })

  it('история журнала — это и есть счётчик попыток: он тоже не обнуляется', async () => {
    const { poisonedVkPostIds } = await import('@/server/integrations/vk-auto-sync')

    // Пост 41 падал дважды в журнале (одна запись 'error' с postId + одна
    // 'no-new-posts', ошибок по нему ровно одна) — счётчик обязан её видеть.
    const poisoned = poisonedVkPostIds(SOURCE_DOC.syncLog)
    expect(poisoned.has(41)).toBe(false)
    expect(poisoned.size).toBe(0)
  })
})

/* ─────────────── 2. причина неудачного фото не глотается ─────────────── */

describe('загрузка фото VK: причина сбоя не теряется', () => {
  it('сетевой сбой: фото пропущено, но причина в логе', async () => {
    const { downloadDedupMedia } = await import('@/server/integrations/vk-auto-sync')

    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('fetch failed: connection reset')),
    )

    const id = await downloadDedupMedia(
      payloadMock(),
      'https://cdn.test/photo.jpg',
      'vk-1-2-0.jpg',
      new Map(),
    )

    expect(id).toBeNull()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('fetch failed')
    expect(warnings[0]).toContain('https://cdn.test/photo.jpg')
  })

  it('не-OK-ответ: фото пропущено, но статус в логе', async () => {
    const { downloadDedupMedia } = await import('@/server/integrations/vk-auto-sync')

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 404 }),
    )

    const id = await downloadDedupMedia(
      payloadMock(),
      'https://cdn.test/photo.jpg',
      'vk-1-2-0.jpg',
      new Map(),
    )

    expect(id).toBeNull()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('404')
  })
})

/* ─────────────── 3. дата заявки: край, а не сбой ─────────────── */

describe('заявка: дата — по канону разбора, а не через Date.parse', () => {
  it('несуществующая дата отвергается (Postgres такую не примет)', () => {
    const validation = validateBookingInput({
      customerName: 'Иван',
      phone: '+7 900 000-00-00',
      type: 'service',
      startDate: '2026-02-30',
    })

    expect(validation.valid).toBe(false)
    expect(validation.errors).toContain('startDate must be a valid date')
  })

  it('29 февраля в невисокосном году — тоже не дата', () => {
    const validation = validateBookingInput({
      customerName: 'Иван',
      phone: '+7 900 000-00-00',
      type: 'service',
      endDate: '2026-02-29',
    })

    expect(validation.valid).toBe(false)
    expect(validation.errors).toContain('endDate must be a valid date')
  })

  it('мусор по-прежнему отвергается', () => {
    const validation = validateBookingInput({
      customerName: 'Иван',
      phone: '+7 900 000-00-00',
      type: 'service',
      startDate: 'не дата',
    })

    expect(validation.valid).toBe(false)
  })

  it('корректные даты принимаются — контракт не сужен', () => {
    for (const value of [
      '2026-12-01',
      '2026-12-01T10:00',
      '2026-12-01T10:00:00',
      '2026-12-01T10:00:00.000Z',
      '2026-12-01T10:00:00+05:00',
      '2026-12-01 10:00:00',
    ]) {
      const validation = validateBookingInput({
        customerName: 'Иван',
        phone: '+7 900 000-00-00',
        type: 'service',
        startDate: value,
      })
      expect(validation.valid, `вход: ${value}`).toBe(true)
    }
  })

  it('без дат заявка остаётся валидной (поля опциональные)', () => {
    const validation = validateBookingInput({
      customerName: 'Иван',
      phone: '+7 900 000-00-00',
      type: 'service',
    })

    expect(validation.valid).toBe(true)
  })
})

/* ─────────────── 4. число заявки: одно место, никогда не Infinity ─────────────── */

describe('заявка: число — по канону, Infinity не доезжает до базы', () => {
  it('readFiniteNumber есть в каноне и отвергает не-конечные значения', async () => {
    // Динамический импорт: на СТАРОМ коде этого экспорта ещё нет, и прямой
    // импорт на уровне файла уронил бы весь набор тестов («no tests» вместо
    // списка падений) — а нужен именно отчёт по проверкам.
    const numbers = (await import('@/utilities/numbers')) as Record<string, unknown>
    const readFiniteNumber = numbers.readFiniteNumber as
      | ((value: unknown) => number | null)
      | undefined

    expect(typeof readFiniteNumber).toBe('function')
    expect(readFiniteNumber?.('12')).toBe(12)
    expect(readFiniteNumber?.('1e999')).toBeNull()
    expect(readFiniteNumber?.(Number.POSITIVE_INFINITY)).toBeNull()
    expect(readFiniteNumber?.('abc')).toBeNull()
    expect(readFiniteNumber?.('')).toBeNull()
    expect(readFiniteNumber?.(null)).toBeNull()
  })

  it('маршрут заявок: `productId: 1e999` не превращается в «Товар #Infinity»', async () => {
    const { POST } = await import('@/app/api/bookings/route')

    const res = await POST(
      jsonRequest('https://gonba.test/api/bookings', {
        customerName: 'Иван',
        phone: '+7 900 000-00-00',
        type: 'other',
        productId: '1e999',
      }),
    )

    // Промт КАРМАНА #1185: id товара разбирается по правилу «положительное
    // целое», и негодное значение — это край (400), а не «тихо без товара».
    // До базы оно и прежде не доезжало, но теперь клиент ещё и получает внятный
    // отказ вместо заявки «просто так».
    expect(res.status).toBe(400)
    expect(creates).toHaveLength(0)
  })

  it('маршрут заявок: `guests: 1e999` не доезжает до базы', async () => {
    const { POST } = await import('@/app/api/bookings/route')

    const res = await POST(
      jsonRequest('https://gonba.test/api/bookings', {
        customerName: 'Иван',
        phone: '+7 900 000-00-00',
        type: 'other',
        guests: '1e999',
      }),
    )

    // Промт КАРМАНА #1185: количество гостей — число, а «число или ничего».
    // Негодное значение отвергается на границе (400), а не молча считается
    // «гостей нет».
    expect(res.status).toBe(400)
    expect(creates).toHaveLength(0)
  })

  it('маршрут заявок: обычные числа работают как раньше', async () => {
    const { POST } = await import('@/app/api/bookings/route')

    const res = await POST(
      jsonRequest('https://gonba.test/api/bookings', {
        customerName: 'Иван',
        phone: '+7 900 000-00-00',
        type: 'other',
        guests: '4',
        productId: '17',
      }),
    )

    expect(res.status).toBe(200)
    const create = creates.at(-1)
    expect(create?.data?.guests).toBe(4)
    expect((create?.data?.notes as string) ?? '').toContain('Товар #17')
  })
})
