import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #519 — «безопасное обслуживание».
 *
 * Закреплён один контур: **конфигурация и правила разбора, у которых есть
 * канон, но копии живут своей жизнью**. Четыре находки, каждая подтверждена
 * замером, а не «на глаз»:
 *
 *   1. **Числа конфигурации читались из env без проверки.** В маршруте раздачи
 *      медиа стояло `Number(process.env.MEDIA_FILE_RATE_LIMIT_COUNT || 240)`.
 *      `Number(...)` — это разбор строки, а не проверка числа, и дальше значение
 *      попадало в код, который с «не-числом» ведёт себя как с числом:
 *        - `NaN` (мусор в env) → сравнение `count >= NaN` **всегда** false →
 *          лимит **никогда** не срабатывает, а `remaining` = `NaN` (в JSON — null);
 *        - `0` → `count >= 0` **всегда** true → после первого запроса **ни один**
 *          не проходит: гейт превращается в стену 429, то есть сайт теряет
 *          картинки (все медиа раздаёт этот прокси);
 *        - окно `0` → корзина истекает мгновенно → лимит не срабатывает никогда.
 *   2. **Разбор флага загрузки жил копией с ПРОТИВОПОЛОЖНЫМ контрактом.**
 *      Канон `readBoolean` («правда только для `true`/`'true'`/`1`/`'1'`) и
 *      локальная копия `parseOverwrite` («ложь только для `false`/`0`/`'false'`/
 *      `'0'`/`'no'`) на одном и том же входе давали разные ответы: на `'yes'`
 *      канон — `false`, копия — `true`. Правило «что считается флагом» должно
 *      жить в одном месте.
 *   3. **Гейт «admin-only» очереди VK-импорта был написан в четырёх местах в
 *      трёх формах**, из которых две — дословные близнецы, а канон
 *      `hasAnyRole` не применялся ни в одном.
 *   4. **Правило «относительный путь медиа → путь фронта» было написано
 *      трижды** — в трёх файлах, тремя формулировками (две из них с
 *      избыточной проверкой `'//'`, которая и так покрыта проверкой `'/'`).
 *
 * Проверка на старом коде: `git stash push -u -- web/src` → этот файл падает
 * (см. приёмку в разборе `docs/mind/runs/2026-12-02-karman-519-safe-maintenance.md`).
 */

/* ─────────────────────────── моки ─────────────────────────── */

const { authUser, ipHash, uploadCalls } = vi.hoisted(() => ({
  authUser: { current: ['admin'] as string[] },
  ipHash: { current: 'ip-hash-default' },
  uploadCalls: [] as Array<{ path: string; overwrite: boolean }>,
}))

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  getPayload: async () => ({
    find: async () => ({ docs: [], totalDocs: 0, totalPages: 1, page: 1, limit: 100 }),
    findByID: async () => null,
    create: async () => ({ id: 1 }),
    update: async () => ({ id: 1 }),
    delete: async () => ({ id: 1 }),
    auth: async () => ({ user: null }),
    logger: { error: () => {}, info: () => {}, warn: () => {} },
  }),
}))

/** Медиа не найдено — маршрут раздачи доходит до БД только после rate-limit. */
vi.mock('@/server/payload/findById', () => ({
  findByIdOrNull: async () => null,
}))

/** Без соли `getRequestIpHash` бросает — подменяем, чтобы тест был про env. */
vi.mock('@/utilities/getRequestIpHash', () => ({
  getRequestIpHash: () => ipHash.current,
}))

vi.mock('@/server/auth/requireAdmin', () => ({
  requireAdmin: async () => ({ authorized: true, user: { roles: authUser.current } }),
}))

vi.mock('@/server/integrations/yandex-disk', () => ({
  ensureYandexPath: async () => {},
  getUploadUrl: async (path: string, overwrite: boolean) => {
    uploadCalls.push({ path, overwrite })
    return { href: 'https://upload.test/href' }
  },
  getDownloadUrl: async () => ({ href: 'https://disk.test/file' }),
  getYandexErrorFromResponse: () => null,
  normalizeApiPath: (value: string) => value,
  YandexDiskError: class YandexDiskError extends Error {},
}))

const jsonRequest = (url: string, body: unknown) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

/**
 * Импорт модуля, которого на СТАРОМ коде ещё нет.
 *
 * Путь передаётся **переменной**: иначе импорт-анализ vite пытается разрешить
 * его на этапе трансформации, не находит — и уронил бы **весь** набор тестов
 * («no tests» вместо списка падений). А нужен именно отчёт по проверкам: какие
 * красные на старом коде (то есть чинимые дефекты), а какие зелёные
 * (контрольные).
 */
const importMaybeMissing = async (relativePath: string): Promise<Record<string, unknown> | null> => {
  try {
    const mod = await import(/* @vite-ignore */ relativePath)
    return mod as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Перезагрузить модуль маршрута раздачи медиа с заданным env.
 *
 * Числа лимита читаются на импорте модуля, поэтому env надо выставить **до**
 * импорта, а сам модуль — перезагрузить (`vi.resetModules`), иначе останется
 * та версия, что загрузилась при первом импорте файла теста.
 *
 * Путь — относительный: в путях с `[id]` алиас `@/` не резолвится
 * импорт-анализом vite, а кавычки в имени каталога иначе ломают разбор.
 */
const loadMediaRoute = async (env: Record<string, string | undefined>) => {
  vi.resetModules()
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value as string)
  }
  return await import('../../src/app/api/media/file/[id]/route')
}

const mediaRequest = () =>
  new Request('https://gonba.test/api/media/file/1', { method: 'GET' })

/** Прогнать N запросов к прокси и вернуть коды ответов. */
const fireMediaRequests = async (
  GET: (request: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>,
  n: number,
) => {
  const statuses: number[] = []
  for (let i = 0; i < n; i += 1) {
    const res = await GET(mediaRequest(), { params: Promise.resolve({ id: '1' }) })
    statuses.push(res.status)
  }
  return statuses
}

beforeEach(() => {
  uploadCalls.length = 0
  ipHash.current = 'ip-hash-default'
  authUser.current = ['admin']
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

/* ─────────── 1. конфигурация: плохое значение не выключает предохранитель ─────────── */

describe('конфигурация: числа из env проходят проверку', () => {
  it('канон readPositiveIntEnv есть и ведёт себя по контракту', async () => {
    // Динамический импорт через переменную: на СТАРОМ коде этого модуля ещё
    // нет, и прямой импорт на уровне файла уронил бы весь набор тестов
    // («no tests» вместо списка падений) — а нужен именно отчёт по проверкам.
    const env = await importMaybeMissing('../../src/utilities/env')
    const readPositiveIntEnv = env?.readPositiveIntEnv as
      | ((name: string, fallback: number) => number)
      | undefined

    expect(typeof readPositiveIntEnv).toBe('function')
    if (!readPositiveIntEnv) return

    vi.stubEnv('SMOKE_INT_OK', '240')
    vi.stubEnv('SMOKE_INT_ZERO', '0')
    vi.stubEnv('SMOKE_INT_NEG', '-5')
    vi.stubEnv('SMOKE_INT_JUNK', 'abc')
    vi.stubEnv('SMOKE_INT_EMPTY', '')
    vi.stubEnv('SMOKE_INT_HUGE', '1e999')
    vi.stubEnv('SMOKE_INT_FRACTION', '2.5')

    // Чистое значение — как есть.
    expect(readPositiveIntEnv('SMOKE_INT_OK', 7)).toBe(240)
    // Нет переменной — дефолт.
    expect(readPositiveIntEnv('SMOKE_INT_ABSENT', 7)).toBe(7)
    // Всё плохое — дефолт (а не NaN/0/«миллисекунда»).
    expect(readPositiveIntEnv('SMOKE_INT_ZERO', 7)).toBe(7)
    expect(readPositiveIntEnv('SMOKE_INT_NEG', 7)).toBe(7)
    expect(readPositiveIntEnv('SMOKE_INT_JUNK', 7)).toBe(7)
    expect(readPositiveIntEnv('SMOKE_INT_EMPTY', 7)).toBe(7)
    expect(readPositiveIntEnv('SMOKE_INT_HUGE', 7)).toBe(7)
    expect(readPositiveIntEnv('SMOKE_INT_FRACTION', 7)).toBe(7)
  })

  it('плохое значение не выключает лимит молча: про него говорят в лог', async () => {
    const env = await importMaybeMissing('../../src/utilities/env')
    const readPositiveIntEnv = env?.readPositiveIntEnv as
      | ((name: string, fallback: number) => number)
      | undefined
    expect(typeof readPositiveIntEnv).toBe('function')
    if (!readPositiveIntEnv) return

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('SMOKE_INT_NOISY', 'nonsense')

    expect(readPositiveIntEnv('SMOKE_INT_NOISY', 5)).toBe(5)
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]?.[0])).toContain('SMOKE_INT_NOISY')
    warn.mockRestore()
  })

  it('маршрут раздачи медиа: мусор в env НЕ отключает лимит', async () => {
    const { GET } = await loadMediaRoute({ MEDIA_FILE_RATE_LIMIT_COUNT: 'abc' })

    // На старом коде limit = NaN → `count >= NaN` всегда false → лимит не
    // срабатывает НИКОГДА, то есть все 300 запросов проходят.
    const statuses = await fireMediaRequests(GET, 300)
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0)
  })

  it('маршрут раздачи медиа: 0 в env НЕ превращает прокси в стену 429', async () => {
    const { GET } = await loadMediaRoute({ MEDIA_FILE_RATE_LIMIT_COUNT: '0' })

    // На старом коде limit = 0 → после первого запроса не проходит НИ ОДИН.
    const statuses = await fireMediaRequests(GET, 5)
    expect(statuses[0]).toBe(404)
    expect(statuses.filter((s) => s === 429)).toHaveLength(0)
  })

  it('маршрут раздачи медиа: корректное значение работает как прежде', async () => {
    const { GET } = await loadMediaRoute({ MEDIA_FILE_RATE_LIMIT_COUNT: '2' })

    const statuses = await fireMediaRequests(GET, 3)
    expect(statuses[0]).toBe(404)
    expect(statuses[1]).toBe(404)
    expect(statuses[2]).toBe(429)
  })

  it('маршрут раздачи медиа: дефолт — 240 запросов в минуту', async () => {
    const { GET } = await loadMediaRoute({ MEDIA_FILE_RATE_LIMIT_COUNT: undefined })

    const statuses = await fireMediaRequests(GET, 241)
    expect(statuses.slice(0, 240).every((s) => s === 404)).toBe(true)
    expect(statuses[240]).toBe(429)
  })
})

/* ─────────── 2. разбор флага: одно правило, два явных контракта ─────────── */

describe('разбор флага: канон и его второй контракт', () => {
  it('оба правила живут в utilities/booleans и различаются явно', async () => {
    const booleans = (await import('@/utilities/booleans')) as Record<string, unknown>
    const readBoolean = booleans.readBoolean as ((value: unknown) => boolean) | undefined
    const readBooleanDefaultTrue = booleans.readBooleanDefaultTrue as
      | ((value: unknown) => boolean)
      | undefined

    expect(typeof readBoolean).toBe('function')
    expect(typeof readBooleanDefaultTrue).toBe('function')
    if (!readBoolean || !readBooleanDefaultTrue) return

    // Канон «правда только для четырёх форм».
    expect(readBoolean(true)).toBe(true)
    expect(readBoolean('true')).toBe(true)
    expect(readBoolean(1)).toBe(true)
    expect(readBoolean('1')).toBe(true)
    expect(readBoolean('yes')).toBe(false)
    expect(readBoolean(null)).toBe(false)
    expect(readBoolean(undefined)).toBe(false)

    // Обратное правило «ложь только для пяти форм».
    expect(readBooleanDefaultTrue(false)).toBe(false)
    expect(readBooleanDefaultTrue(0)).toBe(false)
    expect(readBooleanDefaultTrue('false')).toBe(false)
    expect(readBooleanDefaultTrue('0')).toBe(false)
    expect(readBooleanDefaultTrue('no')).toBe(false)
    expect(readBooleanDefaultTrue(true)).toBe(true)
    expect(readBooleanDefaultTrue('yes')).toBe(true)
    expect(readBooleanDefaultTrue(undefined)).toBe(true)

    // Вот та самая дыра, из-за которой копии и разошлись: на одном входе —
    // противоположные ответы.
    expect(readBoolean('yes')).not.toBe(readBooleanDefaultTrue('yes'))
    expect(readBoolean(null)).not.toBe(readBooleanDefaultTrue(null))
  })

  it('загрузка на Я.Диск: поведение маршрута НЕ изменилось', async () => {
    const { handleYadiskUploadPost } = await import('@/server/endpoints/yadisk/upload')

    // Клиент админки шлёт '1' / '0' — на них оба правила совпадают.
    await handleYadiskUploadPost(
      jsonRequest('https://gonba.test/api/yadisk/upload', {
        path: '/media',
        filename: 'photo.jpg',
        overwrite: '1',
      }),
    )
    await handleYadiskUploadPost(
      jsonRequest('https://gonba.test/api/yadisk/upload', {
        path: '/media',
        filename: 'photo.jpg',
        overwrite: '0',
      }),
    )

    expect(uploadCalls.map((c) => c.overwrite)).toEqual([true, false])
    expect(uploadCalls.map((c) => c.path)).toEqual(['/media/photo.jpg', '/media/photo.jpg'])
  })

  it('загрузка на Я.Диск: значения, которых клиент не шлёт, — как раньше', async () => {
    const { handleYadiskUploadPost } = await import('@/server/endpoints/yadisk/upload')

    // Поле отсутствует → «перезаписать» (прежнее поведение копии).
    await handleYadiskUploadPost(
      jsonRequest('https://gonba.test/api/yadisk/upload', {
        path: '/media',
        filename: 'a.jpg',
      }),
    )
    await handleYadiskUploadPost(
      jsonRequest('https://gonba.test/api/yadisk/upload', {
        path: '/media',
        filename: 'b.jpg',
        overwrite: 'yes',
      }),
    )
    await handleYadiskUploadPost(
      jsonRequest('https://gonba.test/api/yadisk/upload', {
        path: '/media',
        filename: 'c.jpg',
        overwrite: false,
      }),
    )

    expect(uploadCalls.map((c) => c.overwrite)).toEqual([true, true, false])
  })
})

/* ─────────── 3. гейт роли: один канон, тот же набор ролей ─────────── */

describe('гейт «admin-only»: один канон, набор ролей прежний', () => {
  it('набор ролей очереди VK записан явно и не расширен', async () => {
    const roles = (await import('@/server/auth/roles')) as Record<string, unknown>
    const VK_IMPORT_QUEUE_ROLES = roles.VK_IMPORT_QUEUE_ROLES as readonly string[] | undefined

    expect(VK_IMPORT_QUEUE_ROLES).toBeDefined()
    // Ровно `admin`: сужение `requireAdmin` (admin|manager) здесь намеренное.
    expect([...(VK_IMPORT_QUEUE_ROLES ?? [])]).toEqual(['admin'])
  })

  it('список очереди VK: manager — 403, admin — 200', async () => {
    const { GET } = await import('@/app/api/vk-import/queue/route')

    authUser.current = ['manager']
    const denied = await GET(new Request('https://gonba.test/api/vk-import/queue'))
    expect(denied.status).toBe(403)

    authUser.current = ['admin']
    const allowed = await GET(new Request('https://gonba.test/api/vk-import/queue'))
    expect(allowed.status).toBe(200)
  })

  it('публикация из очереди VK: manager — 403', async () => {
    const { POST } = await import('../../src/app/api/vk-import/queue/[id]/publish/route')

    authUser.current = ['manager']
    const res = await POST(new Request('https://gonba.test/api/vk-import/queue/1/publish'), {
      params: Promise.resolve({ id: '1' }),
    })
    expect(res.status).toBe(403)
  })

  it('отмена в очереди VK: manager — 403', async () => {
    const { POST } = await import('../../src/app/api/vk-import/queue/[id]/discard/route')

    authUser.current = ['manager']
    const res = await POST(new Request('https://gonba.test/api/vk-import/queue/1/discard'), {
      params: Promise.resolve({ id: '1' }),
    })
    expect(res.status).toBe(403)
  })

  it('коллекция пользователей: admin-доступ и назначение роли — по канону', async () => {
    const { Users } = await import('@/collections/Users')
    const { adminOnly } = await import('@/access/adminOnly')

    const admin = Users.access?.admin as (args: unknown) => boolean
    const rolesField = Users.fields?.find((f) => 'name' in f && f.name === 'roles')

    // admin-доступ к коллекции: admin — да, manager — нет (как и раньше).
    expect(admin({ req: { user: { roles: ['admin'] } } })).toBe(true)
    expect(admin({ req: { user: { roles: ['manager'] } } })).toBe(false)
    expect(admin({ req: { user: null } })).toBe(false)
    // Роль назначает только admin — тот же результат, что у канона adminOnly.
    expect(
      adminOnly({ req: { user: { roles: ['admin'] } } } as never),
    ).toBe(true)
    expect(
      adminOnly({ req: { user: { roles: ['manager'] } } } as never),
    ).toBe(false)

    expect(rolesField).toBeDefined()
    const access = (rolesField as { access?: { create?: (args: unknown) => boolean } }).access
    expect(access?.create?.({ req: { user: { roles: ['admin'] } } })).toBe(true)
    expect(access?.create?.({ req: { user: { roles: ['manager'] } } })).toBe(false)
  })
})

/* ─────────── 4. путь медиа: одно правило на проект ─────────── */

describe('путь к медиа: одно правило на проект', () => {
  it('канон toFrontendMediaPath есть и ведёт себя по контракту', async () => {
    const media = await importMaybeMissing('../../src/utilities/mediaPath')
    const toFrontendMediaPath = media?.toFrontendMediaPath as ((url: string) => string) | undefined

    expect(typeof toFrontendMediaPath).toBe('function')
    if (!toFrontendMediaPath) return

    // Имя файла → путь фронта.
    expect(toFrontendMediaPath('photo.jpg')).toBe('/media/photo.jpg')
    // Уже готовый путь — не трогаем.
    expect(toFrontendMediaPath('/media/photo.jpg')).toBe('/media/photo.jpg')
    expect(toFrontendMediaPath('/api/media/file/699')).toBe('/api/media/file/699')
    // Абсолютный и protocol-relative URL — не трогаем.
    expect(toFrontendMediaPath('https://cdn.test/photo.jpg')).toBe('https://cdn.test/photo.jpg')
    expect(toFrontendMediaPath('http://cdn.test/photo.jpg')).toBe('http://cdn.test/photo.jpg')
    expect(toFrontendMediaPath('//cdn.test/photo.jpg')).toBe('//cdn.test/photo.jpg')
  })

  it('обложка проекта: тот же результат, что и раньше', async () => {
    const { projectMediaUrl } = await import('@/components/ProjectWorld/projectImage')

    expect(projectMediaUrl({ url: 'photo.jpg' })).toBe('/media/photo.jpg')
    expect(projectMediaUrl({ url: '/media/photo.jpg' })).toBe('/media/photo.jpg')
    expect(projectMediaUrl({ url: 'https://cdn.test/p.jpg' })).toBe('https://cdn.test/p.jpg')
    expect(projectMediaUrl({ url: null })).toBeNull()
  })
})
