import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readIsoTimestamp } from '@/utilities/dates'
import { readBoundedInt } from '@/utilities/numbers'
import { readJsonObject } from '@/utilities/requestBody'

/**
 * Промт КАРМАНА #420 — «безопасное обслуживание».
 *
 * Здесь закреплён один контур: **разбор входных данных маршрутов**. Три класса
 * дефектов, все три подтверждены замером (локальный Postgres + исходники
 * Payload 16.3.8), а не «на глаз»:
 *
 *   1. Тело `null` — валидный JSON, но не объект. `request.json()` возвращает
 *      `null` БЕЗ исключения, и маршруты, кастущие тело к объекту, падали
 *      `TypeError` → 500 вместо 400.
 *   2. `limit`/`page` из query — `Number('abc')` даёт `NaN`, `Math.min`/`Math.max`
 *      его не гасят, `NaN` доезжает до SQL (`LIMIT nan` → Postgres: «столбец
 *      "nan" не существует») → 500; а `NaN` в ответе превращается в `null`
 *      (`JSON.stringify(NaN)`), то есть контракт пагинации разрушался.
 *   3. `since` — дата уходит в SQL без проверки (Payload проверяет пути и
 *      операторы, но не значения дат) → Postgres: «неверный синтаксис для типа
 *      timestamp with time zone» → 500.
 */

/* ─────────────────────── общие заглушки маршрутов ─────────────────────── */

type FindArgs = {
  collection?: string
  limit?: number
  page?: number
  where?: Record<string, unknown>
}

/** Все вызовы `payload.find` из тестируемых маршрутов. */
const { findCalls } = vi.hoisted(() => ({ findCalls: [] as FindArgs[] }))

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  getPayload: async () => ({
    find: async (args: FindArgs) => {
      findCalls.push(args)
      return {
        docs: [],
        totalDocs: 0,
        totalPages: 1,
        page: 1,
        limit: 1,
        hasNextPage: false,
        hasPrevPage: false,
      }
    },
    create: async () => ({ id: 1 }),
    update: async () => ({ id: 1 }),
    delete: async () => ({ id: 1 }),
    auth: async () => ({ user: { id: 1, roles: ['admin'] } }),
    logger: { error: () => {} },
  }),
  createPayloadRequest: async () => ({
    user: { id: 1, roles: ['admin'] },
    payload: {
      find: async (args: FindArgs) => {
        findCalls.push(args)
        return { docs: [], totalDocs: 0, totalPages: 1 }
      },
      delete: async () => ({ id: 1 }),
      logger: { error: () => {} },
    },
  }),
}))

vi.mock('@/server/auth/requireAdmin', () => ({
  requireAdmin: async () => ({
    authorized: true,
    status: 200,
    message: '',
    user: { id: 1, roles: ['admin'] },
  }),
}))

vi.mock('@/app/(frontend)/projects/queries', () => ({
  queryProjectBySlug: async () => ({ id: 1, slug: 'demo', chat: { enabled: true } }),
}))

vi.mock('@/server/ugc/s3', () => ({
  buildObjectKey: () => 'media/lenta/202601/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg',
  isAllowedMime: () => true,
  isS3Configured: () => true,
  presignUpload: async () => 'https://s3.test/put',
  publicUrl: (key: string) => `https://cdn.test/${key}`,
}))

const jsonRequest = (url: string, body: string, method = 'POST') =>
  new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body,
  })

beforeEach(() => {
  findCalls.length = 0
  process.env.IP_HASH_SALT = 'test-salt'
})

afterEach(() => {
  delete process.env.IP_HASH_SALT
})

/* ───────────────── 1. числа: одно место, никогда не NaN ───────────────── */

describe('readBoundedInt', () => {
  it('нечисловое значение → дефолт, а не NaN', () => {
    const options = { fallback: 50, min: 1, max: 200 }
    expect(readBoundedInt('abc', options)).toBe(50)
    expect(readBoundedInt('', options)).toBe(50)
    expect(readBoundedInt('   ', options)).toBe(50)
    expect(readBoundedInt(null, options)).toBe(50)
    expect(readBoundedInt(undefined, options)).toBe(50)
    expect(readBoundedInt(true, options)).toBe(50)
    expect(readBoundedInt({}, options)).toBe(50)
    expect(readBoundedInt(Number.NaN, options)).toBe(50)
    expect(readBoundedInt(Number.POSITIVE_INFINITY, options)).toBe(50)
  })

  it('число приводится к целому и зажимается в границы', () => {
    const options = { fallback: 50, min: 1, max: 200 }
    expect(readBoundedInt('10', options)).toBe(10)
    expect(readBoundedInt(10, options)).toBe(10)
    expect(readBoundedInt('1.9', options)).toBe(1)
    expect(readBoundedInt('0', options)).toBe(1)
    expect(readBoundedInt('-5', options)).toBe(1)
    expect(readBoundedInt('1000', options)).toBe(200)
  })

  it('верхняя граница необязательна (страница может быть любой)', () => {
    expect(readBoundedInt('999999', { fallback: 1, min: 1 })).toBe(999999)
  })
})

/* ─────────────────── 2. дата: мусор не доезжает до SQL ─────────────────── */

describe('readIsoTimestamp', () => {
  it('принимает то, что понимает Postgres, и не переформатирует', () => {
    const cases = [
      '2026-12-01',
      '2026-12-01T10:00:00.000Z',
      '2026-12-01T10:00:00Z',
      '2026-12-01T10:00:00+05:00',
      '2026-12-01T10:00:00+0530',
      '2026-12-01 10:00:00',
    ]
    for (const value of cases) {
      expect(readIsoTimestamp(value), `вход: ${value}`).toBe(value)
    }
  })

  it('отвергает мусор, который Postgres не примет', () => {
    const cases = [
      'garbage',
      'не дата',
      '2026-13-01',
      '2026-12-01T25:00:00Z',
      '2026-12-01T10:60:00Z',
      '2026-12-01T10:00:00+16:00',
      '',
      '   ',
    ]
    for (const value of cases) {
      expect(readIsoTimestamp(value), `вход: ${value}`).toBeNull()
    }
  })

  it('отвергает несуществующую дату, которую JS считает датой', () => {
    // `Date.parse('2026-02-30')` молча перекатывает на 2 марта — Postgres такую
    // дату не принимает («значение поля типа date/time вне диапазона»).
    expect(Number.isNaN(Date.parse('2026-02-30'))).toBe(false)
    expect(readIsoTimestamp('2026-02-30')).toBeNull()
  })

  it('не-строки — не дата', () => {
    expect(readIsoTimestamp(null)).toBeNull()
    expect(readIsoTimestamp(undefined)).toBeNull()
    expect(readIsoTimestamp(1767225600000)).toBeNull()
  })
})

/* ───────────── 3. маршруты: край даёт предсказуемый код, а не 500 ───────────── */

describe('маршруты: битое/не-объектное тело — 400, а не 500', () => {
  it('sign-upload: тело `null` → 400', async () => {
    const { POST } = await import('@/app/api/ugc/sign-upload/route')
    const res = await POST(jsonRequest('https://gonba.test/api/ugc/sign-upload', 'null'))
    expect(res.status).toBe(400)
  })

  it('sign-upload: оборванное тело → 400', async () => {
    const { POST } = await import('@/app/api/ugc/sign-upload/route')
    const res = await POST(jsonRequest('https://gonba.test/api/ugc/sign-upload', '{"kind":'))
    expect(res.status).toBe(400)
  })

  it('чат: тело `null` → 400', async () => {
    const { POST } = await import('@/app/api/projects/[slug]/chat/route')
    const res = await POST(jsonRequest('https://gonba.test/api/projects/demo/chat', 'null'), {
      params: Promise.resolve({ slug: 'demo' }),
    })
    expect(res.status).toBe(400)
  })

  it('yadisk-sync: тело `null` не роняет маршрут', async () => {
    const { POST } = await import('@/app/yadisk-api/sync/route')
    const res = await POST(jsonRequest('https://gonba.test/api/yadisk-api/sync', 'null'))
    expect(res.status).toBe(200)
  })

  it('vk-auto-sync trigger: тело `null` не роняет маршрут', async () => {
    const { POST } = await import('@/app/api/vk-auto-sync/trigger/route')
    const res = await POST(jsonRequest('https://gonba.test/api/vk-auto-sync/trigger', 'null'))
    expect(res.status).toBe(200)
  })
})

describe('маршруты: нечисловые параметры пагинации не доезжают до SQL как NaN', () => {
  it('очередь VK-импорта: `?limit=abc` → конечный limit в запросе', async () => {
    const { GET } = await import('@/app/api/vk-import/queue/route')
    const res = await GET(new Request('https://gonba.test/api/vk-import/queue?limit=abc'))

    expect(res.status).toBe(200)
    const call = findCalls.at(-1)
    expect(call).toBeDefined()
    expect(Number.isFinite(call?.limit)).toBe(true)
    expect(call?.limit).toBe(100)
  })

  it('очередь VK-импорта: `?page=abc` → в ответе число, а не null', async () => {
    const { GET } = await import('@/app/api/vk-import/queue/route')
    const res = await GET(new Request('https://gonba.test/api/vk-import/queue?page=abc'))

    expect(res.status).toBe(200)
    const body = (await res.json()) as { pagination?: { page?: unknown; totalPages?: unknown } }
    expect(body.pagination?.page).toBe(1)
    expect(body.pagination?.totalPages).toBe(1)
  })

  it('чат: `?limit=abc` → конечный limit в запросе', async () => {
    const { GET } = await import('@/app/api/projects/[slug]/chat/route')
    const res = await GET(new Request('https://gonba.test/api/projects/demo/chat?limit=abc'), {
      params: Promise.resolve({ slug: 'demo' }),
    })

    expect(res.status).toBe(200)
    const call = findCalls.at(-1)
    expect(Number.isFinite(call?.limit)).toBe(true)
    expect(call?.limit).toBe(50)
  })
})

describe('маршруты: мусорная дата — 400, а не 500', () => {
  it('чат: `?since=garbage` → 400 и без похода в базу', async () => {
    const { GET } = await import('@/app/api/projects/[slug]/chat/route')
    const res = await GET(new Request('https://gonba.test/api/projects/demo/chat?since=garbage'), {
      params: Promise.resolve({ slug: 'demo' }),
    })

    expect(res.status).toBe(400)
    expect(findCalls).toHaveLength(0)
  })

  it('чат: `?since=2026-02-30` → 400 (такую дату Postgres не принимает)', async () => {
    const { GET } = await import('@/app/api/projects/[slug]/chat/route')
    const res = await GET(new Request('https://gonba.test/api/projects/demo/chat?since=2026-02-30'), {
      params: Promise.resolve({ slug: 'demo' }),
    })

    expect(res.status).toBe(400)
    expect(findCalls).toHaveLength(0)
  })

  it('чат: валидная дата доходит до запроса как раньше', async () => {
    const { GET } = await import('@/app/api/projects/[slug]/chat/route')
    const res = await GET(
      new Request('https://gonba.test/api/projects/demo/chat?since=2026-12-01T10:00:00.000Z'),
      { params: Promise.resolve({ slug: 'demo' }) },
    )

    expect(res.status).toBe(200)
    const call = findCalls.at(-1)
    expect((call?.where as { createdAt?: { greater_than?: unknown } })?.createdAt?.greater_than).toBe(
      '2026-12-01T10:00:00.000Z',
    )
  })
})

describe('yadisk-sync: заявленный дефолт limit наконец срабатывает', () => {
  it('GET без параметров → limit 50 (раньше был 1: `Number(null)` — это 0)', async () => {
    const { GET } = await import('@/app/yadisk-api/sync/route')
    const res = await GET(new Request('https://gonba.test/api/yadisk-api/sync'))

    expect(res.status).toBe(200)
    const call = findCalls.at(-1)
    expect(call?.limit).toBe(50)
  })

  it('POST без тела → те же дефолты', async () => {
    const { POST } = await import('@/app/yadisk-api/sync/route')
    const res = await POST(jsonRequest('https://gonba.test/api/yadisk-api/sync', '{}'))

    expect(res.status).toBe(200)
    const call = findCalls.at(-1)
    expect(call?.limit).toBe(50)
    expect(call?.page).toBe(1)
  })
})

/* ─────────────── 4. тело: одна реализация разбора на проект ─────────────── */

describe('readJsonObject — общий контракт разбора тела', () => {
  it('тело `null` → null (это не объект)', async () => {
    await expect(readJsonObject(jsonRequest('https://gonba.test/api/x', 'null'))).resolves.toBeNull()
  })

  it('массив → null', async () => {
    await expect(readJsonObject(jsonRequest('https://gonba.test/api/x', '[1,2]'))).resolves.toBeNull()
  })
})
