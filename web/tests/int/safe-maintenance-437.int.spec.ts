import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #437 — «безопасное обслуживание».
 *
 * Контур: **обход выборки с мутацией + разбор пути/флага в одном месте**.
 *
 *   1. Обход пачки, в которой сама пачка меняется. `payload.find` по страницам —
 *      это OFFSET (`offset = (page - 1) * limit`,
 *      `@payloadcms/drizzle/dist/find/findMany.js`), а `totalPages` считается
 *      отдельным `countDistinct` по той же выборке. Обновляя `yandexPath` (поле,
 *      по которому построен `where`), мы выводим записи из выборки — следующий
 *      OFFSET-шаг их пропускает. Итог был не косметическим: после переноса
 *      папки часть медиатеки оставалась со старым путём → битые превью через
 *      `/api/media/file/[id]`. Тот же класс — чистка корзины: удаляем из списка
 *      корзины элементы, которые сами же обходим.
 *   2. `like` по ТЕКСТОВОМУ полю — это не «начинается с», а «содержит каждое
 *      пробельное слово»: `ILIKE '%/Мои%' AND ILIKE '%фото/%'`
 *      (`@payloadcms/drizzle/dist/queries/parseParams.js`). Для пути с
 *      пробелом отбор разъезжался. `contains` — это одно `ILIKE '%значение%'`
 *      целиком.
 *   3. Две копии одного правила: `getParentPath` (сервер + клиент) и разбор
 *      булева (`toBool` + инлайновая проверка) — сведены в общие модули.
 *
 * Мок `payload` ниже честно воспроизводит семантику Payload: `like` с
 * разбиением по словам, `contains` одним `ILIKE`, OFFSET-пагинация и
 * пересчёт `totalPages` по текущему состоянию выборки.
 */

/* ─────────────────────── мок коллекции `media` ─────────────────────── */

type MediaDoc = {
  id: number
  yandexPath: string
  yandexCheckedAt?: string | null
}

type Where = Record<string, unknown>

const { store, calls } = vi.hoisted(() => ({
  store: {
    media: [] as MediaDoc[],
    trash: [] as Array<{ path: string; modified: string }>,
  },
  calls: {
    find: [] as Array<{ collection?: string; where?: unknown; limit?: number; page?: number }>,
    update: [] as Array<{ id?: unknown; data?: unknown }>,
    deleted: [] as string[],
    fetch: [] as string[],
  },
}))

/** `ILIKE`-шаблон: `%` — любая последовательность, `_` — ровно один символ. */
const likeToRegExp = (pattern: string) => {
  let out = ''
  for (const ch of pattern) {
    if (ch === '%') out += '.*'
    else if (ch === '_') out += '.'
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`, 'i')
}

/**
 * Отбор по текстовому полю — ровно как у Payload:
 *   `equals`   → `=`
 *   `contains` → `ILIKE '%значение%'` (одно значение целиком)
 *   `like`     → `AND(ILIKE '%слово%')` по ПРОБЕЛЬНЫМ словам значения
 */
const matchTextCondition = (value: string, condition: Record<string, unknown>) => {
  for (const [operator, raw] of Object.entries(condition)) {
    if (typeof raw !== 'string') {
      throw new Error(`оператор ${operator} не эмулирован`)
    }
    if (operator === 'equals') {
      if (value !== raw) return false
    } else if (operator === 'contains') {
      if (!likeToRegExp(`%${raw}%`).test(value)) return false
    } else if (operator === 'like') {
      const words = raw.split(' ').filter(Boolean)
      if (!words.every((word) => likeToRegExp(`%${word}%`).test(value))) return false
    } else {
      throw new Error(`оператор ${operator} не эмулирован`)
    }
  }
  return true
}

const matchesWhere = (doc: MediaDoc, where?: Where): boolean => {
  if (!where) return true
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'or') {
      const branches = (condition as Where[]) ?? []
      return branches.some((branch) => matchesWhere(doc, branch))
    }
    if (key === 'and') {
      const branches = (condition as Where[]) ?? []
      return branches.every((branch) => matchesWhere(doc, branch))
    }
    return matchTextCondition(doc.yandexPath, condition as Record<string, unknown>)
  })
}

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  getPayload: async () => ({
    find: async (args: { collection?: string; where?: Where; limit?: number; page?: number }) => {
      calls.find.push(args)
      if (args.collection !== 'media') {
        return { docs: [], totalDocs: 0, totalPages: 1, page: args.page ?? 1, limit: args.limit ?? 10 }
      }

      // Отбор — по ТЕКУЩЕМУ состоянию выборки, как в настоящем Payload.
      const selected = store.media.filter((doc) => matchesWhere(doc, args.where))
      const limit = args.limit ?? 10
      const page = args.page ?? 1
      const offset = (page - 1) * limit
      const docs = selected.slice(offset, offset + limit)

      return {
        docs,
        totalDocs: selected.length,
        totalPages: Math.max(1, Math.ceil(selected.length / limit)),
        page,
        limit,
      }
    },
    update: async (args: { id?: unknown; data?: { yandexPath?: string; yandexCheckedAt?: null } }) => {
      calls.update.push(args)
      const doc = store.media.find((item) => item.id === args.id)
      if (doc && args.data) {
        if (typeof args.data.yandexPath === 'string') doc.yandexPath = args.data.yandexPath
        if ('yandexCheckedAt' in args.data) doc.yandexCheckedAt = args.data.yandexCheckedAt
      }
      return doc
    },
    findGlobal: async () => ({}),
    // Движок «где используется файл» (промт КАРМАНА #943) ходит в БД сырым
    // SQL через `payload.db.pool`. Здесь проверяется отбор по папке, а не
    // места использования, — поэтому движок отвечает «ничего не нашлось».
    db: {
      pool: {
        query: async () => ({ rows: [] }),
      },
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

/* ─────────────────────── мок HTTP Яндекс.Диска ─────────────────────── */

const jsonResponse = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as unknown as Response

const OLD_TIMESTAMP = '2020-01-01T00:00:00.000Z'

const installFetchMock = () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString())
      calls.fetch.push(url.toString())

      if (url.pathname.endsWith('/resources/move')) {
        return jsonResponse({})
      }

      if (url.pathname.endsWith('/resources') && init?.method === 'PUT') {
        return jsonResponse({})
      }

      if (url.pathname.endsWith('/resources') && init?.method === 'DELETE') {
        const path = url.searchParams.get('path') || ''
        calls.deleted.push(path)
        const index = store.trash.findIndex((item) => item.path === path)
        if (index >= 0) store.trash.splice(index, 1)
        return jsonResponse({})
      }

      if (url.pathname.endsWith('/resources')) {
        const offset = Number(url.searchParams.get('offset') || 0)
        const limit = Number(url.searchParams.get('limit') || 100)
        const items = store.trash
          .slice(offset, offset + limit)
          .map((item) => ({ path: item.path, modified: item.modified, created: item.modified }))
        return jsonResponse({ _embedded: { items, total: store.trash.length } })
      }

      return jsonResponse({}, 404)
    }),
  )
}

const jsonRequest = (url: string, body: unknown) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

beforeEach(() => {
  store.media = []
  store.trash = []
  calls.find.length = 0
  calls.update.length = 0
  calls.deleted.length = 0
  calls.fetch.length = 0
  process.env.YANDEX_DISK_TOKEN = 'test-token'
  // Базовый путь Диска — из окружения, а тест не должен зависеть от локального
  // `.env`: иначе пути в моке и в адресах API разъезжаются.
  process.env.YANDEX_DISK_BASE_PATH = '/'
  installFetchMock()
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.YANDEX_DISK_TOKEN
  delete process.env.YANDEX_DISK_BASE_PATH
})

const seedMedia = (count: number, prefix = '/photos/') => {
  for (let index = 0; index < count; index += 1) {
    store.media.push({ id: index + 1, yandexPath: `${prefix}file-${index}.jpg` })
  }
}

/* ─────────────── 1. обход мутируемой выборки: перенос папки ─────────────── */

describe('перенос папки на Яндекс.Диске обновляет ВСЮ медиатеку', () => {
  it('обновлены все записи, а не только первая страница', async () => {
    // 250 записей при limit=100 — это три страницы. Старый код менял `yandexPath`
    // (поле, по которому построен `where`) прямо во время обхода: записи
    // выпадали из выборки, OFFSET сдвигался, и часть медиатеки оставалась со
    // старым путём.
    seedMedia(250)

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    const res = await handleYadiskPost(
      jsonRequest('https://gonba.test/yadisk-api', {
        action: 'move',
        from: '/photos',
        to: '/archive',
        syncMedia: true,
        isDir: true,
      }),
    )

    expect(res.status).toBe(200)
    expect(store.media).toHaveLength(250)

    const stale = store.media.filter((doc) => !doc.yandexPath.startsWith('/archive/'))
    expect(stale.map((doc) => doc.yandexPath)).toEqual([])
  })

  it('файлы из соседней папки с похожим именем не задеты', async () => {
    store.media.push(
      { id: 1, yandexPath: '/photos/a.jpg' },
      { id: 2, yandexPath: '/photos/sub/b.jpg' },
      { id: 3, yandexPath: '/photos-old/c.jpg' },
      { id: 4, yandexPath: '/Архив/photos/d.jpg' },
    )

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    await handleYadiskPost(
      jsonRequest('https://gonba.test/yadisk-api', {
        action: 'move',
        from: '/photos',
        to: '/archive',
        syncMedia: true,
        isDir: true,
      }),
    )

    const byId = new Map(store.media.map((doc) => [doc.id, doc.yandexPath]))
    expect(byId.get(1)).toBe('/archive/a.jpg')
    expect(byId.get(2)).toBe('/archive/sub/b.jpg')
    // Граница папки — строго по «/»: «/photos-old/» и «/Архив/photos/» — другие папки.
    expect(byId.get(3)).toBe('/photos-old/c.jpg')
    expect(byId.get(4)).toBe('/Архив/photos/d.jpg')
  })

  it('перенос одного файла меняет ровно одну запись', async () => {
    store.media.push(
      { id: 1, yandexPath: '/photos/a.jpg' },
      { id: 2, yandexPath: '/photos/b.jpg' },
    )

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    await handleYadiskPost(
      jsonRequest('https://gonba.test/yadisk-api', {
        action: 'move',
        from: '/photos/a.jpg',
        to: '/archive/a.jpg',
        syncMedia: true,
        isDir: false,
      }),
    )

    const byId = new Map(store.media.map((doc) => [doc.id, doc.yandexPath]))
    expect(byId.get(1)).toBe('/archive/a.jpg')
    expect(byId.get(2)).toBe('/photos/b.jpg')
  })

  it('путь с пробелом отбирается по границе папки, а не по словам', async () => {
    store.media.push(
      { id: 1, yandexPath: '/Мои фото/a.jpg' },
      { id: 2, yandexPath: '/Мои/фото/b.jpg' },
    )

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    await handleYadiskPost(
      jsonRequest('https://gonba.test/yadisk-api', {
        action: 'move',
        from: '/Мои фото',
        to: '/Архив',
        syncMedia: true,
        isDir: true,
      }),
    )

    const byId = new Map(store.media.map((doc) => [doc.id, doc.yandexPath]))
    expect(byId.get(1)).toBe('/Архив/a.jpg')
    // «/Мои/фото/b.jpg» — это ДРУГАЯ папка: разбиение значения по пробелам
    // («/Мои» + «фото/») видело её как «внутри /Мои фото».
    expect(byId.get(2)).toBe('/Мои/фото/b.jpg')
  })

  it('SQL-фильтр берёт подстроку целиком (`contains`), а не по словам (`like`)', async () => {
    seedMedia(3)

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    await handleYadiskPost(
      jsonRequest('https://gonba.test/yadisk-api', {
        action: 'move',
        from: '/Мои фото',
        to: '/Архив',
        syncMedia: true,
        isDir: true,
      }),
    )

    const mediaCall = calls.find.find((call) => call.collection === 'media')
    expect(mediaCall).toBeDefined()
    const where = mediaCall?.where as { yandexPath?: Record<string, unknown> }
    expect(where.yandexPath).toEqual({ contains: '/Мои фото/' })
    expect(where.yandexPath?.like).toBeUndefined()
  })
})

/* ─────────────── 1б. перенос пути: корень не склеивается ─────────────── */

describe('перенос пути между папками не склеивает корень', () => {
  it('перенос В корень — без двойного слеша', async () => {
    store.media.push({ id: 1, yandexPath: '/photos/a.jpg' })

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    await handleYadiskPost(
      jsonRequest('https://gonba.test/yadisk-api', {
        action: 'move',
        from: '/photos',
        to: '/',
        syncMedia: true,
        isDir: true,
      }),
    )

    // Наивная склейка `to + path.slice(from)` дала бы '//a.jpg' — такого пути
    // на Диске нет.
    expect(store.media[0].yandexPath).toBe('/a.jpg')
  })

  it('перенос ИЗ корня — с одним слешем', async () => {
    store.media.push({ id: 1, yandexPath: '/photos/a.jpg' })

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    await handleYadiskPost(
      jsonRequest('https://gonba.test/yadisk-api', {
        action: 'move',
        from: '/',
        to: '/archive',
        syncMedia: true,
        isDir: true,
      }),
    )

    // Наивная склейка дала бы '/archivephotos/a.jpg' — без слеша.
    expect(store.media[0].yandexPath).toBe('/archive/photos/a.jpg')
  })
})

/* ─────────────── 2.usage: отбор по папке, а не по словам ─────────────── */
describe('usage: поиск использований по папке не цепляет соседние папки', () => {
  it('в выборку попадает только то, что лежит внутри запрошенной папки', async () => {
    store.media.push(
      { id: 1, yandexPath: '/Мои фото/a.jpg' },
      { id: 2, yandexPath: '/Мои/фото/b.jpg' },
    )

    const { POST } = await import('@/app/yadisk-api/usage/route')
    const res = await POST(
      jsonRequest('https://gonba.test/yadisk-api/usage', { paths: ['/Мои фото'] }),
    )
    expect(res.status).toBe(200)

    const mediaCall = calls.find.find((call) => call.collection === 'media')
    expect(mediaCall).toBeDefined()

    const selected = store.media.filter((doc) => matchesWhere(doc, mediaCall?.where as Where))
    expect(selected.map((doc) => doc.id)).toEqual([1])

    // Как было раньше: `like` разбивал значение по пробелам («/Мои» + «фото/»),
    // и в выборку попадала СОСЕДНЯЯ папка — usage показывал файлы, которых
    // в запрошенной папке нет.
    const legacySelected = store.media.filter((doc) =>
      matchesWhere(doc, { yandexPath: { like: '/Мои фото/' } }),
    )
    expect(legacySelected.map((doc) => doc.id)).toEqual([1, 2])
  })
})

/* ─────────────── 3. корзина: протухшее вычищается целиком ─────────────── */
describe('чистка корзины вычищает протухшее целиком', () => {
  it('удалены все протухшие элементы, а не только первая страница', async () => {
    for (let index = 0; index < 250; index += 1) {
      store.trash.push({ path: `/.trash/old-${index}.jpg`, modified: OLD_TIMESTAMP })
    }

    const { cleanupYandexTrash } = await import('@/server/integrations/yandex-disk')
    await cleanupYandexTrash('/.trash', 10)

    expect(calls.deleted).toHaveLength(250)
    expect(store.trash).toHaveLength(0)
  })

  it('свежие элементы остаются, протухшие — удаляются', async () => {
    store.trash.push({ path: '/.trash/fresh.jpg', modified: new Date().toISOString() })
    store.trash.push({ path: '/.trash/old.jpg', modified: OLD_TIMESTAMP })

    const { cleanupYandexTrash } = await import('@/server/integrations/yandex-disk')
    await cleanupYandexTrash('/.trash', 10)

    // Свежий элемент остался в корзине, протухший — удалён.
    expect(store.trash.map((item) => item.path)).toEqual(['/.trash/fresh.jpg'])
    expect(calls.deleted).toEqual(['/.trash/old.jpg'])
  })
})

/* ─────────────── 3. разбор пути и флага — одно место на проект ─────────────── */

describe('разбор пути и флага живёт в одном месте', () => {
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

  const sourceFiles = walk(SRC).map((file) => ({
    rel: relative(SRC, file).split('\\').join('/'),
    source: readFileSync(file, 'utf8'),
  }))

  it('обход исходников что-то нашёл — иначе проверки ниже декоративны', () => {
    expect(sourceFiles.length).toBeGreaterThan(100)
  })

  it('`getParentPath` реализован ровно один раз', () => {
    const definitions = sourceFiles.filter((file) =>
      /(const|function)\s+getParentPath\s*[=(]/.test(file.source),
    )
    expect(definitions.map((file) => file.rel)).toEqual(['utilities/diskPaths.ts'])
  })

  it('разбор булева реализован ровно один раз', () => {
    const definitions = sourceFiles.filter((file) =>
      /===\s*true\s*\|\|\s*\w+\s*===\s*'true'/.test(file.source),
    )
    expect(definitions.map((file) => file.rel)).toEqual(['utilities/booleans.ts'])
  })

  it('по пути на Диске не ищем через `like` (у него разбиение по словам)', () => {
    const offenders = sourceFiles.filter((file) => /yandexPath[\s\S]{0,60}?\blike\s*:/.test(file.source))
    expect(offenders.map((file) => file.rel)).toEqual([])
  })
})
