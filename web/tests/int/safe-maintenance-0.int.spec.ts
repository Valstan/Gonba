import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { SRC, codeOf, relative, srcFiles } from './helpers/sourceTree'

/**
 * Промт КАРМАНА #0 — «безопасное обслуживание». Три контура: дубли правил
 * чтения документа коллекции, мёртвый код и расхождения копий.
 *
 * **1. Дубли: правило «найти документ коллекции по slug» было написано шесть
 * раз.** По копии в каждой странице-карточке: `pages`, `posts`, `events`,
 * `services`, `products`, `projects`. Копии **уже разошлись**:
 *
 *   - `services` и `products` **не читали** `draftMode()` вовсе → черновик там
 *     недостижим, даже когда режим предпросмотра включён. Для `products` это
 *     верно (черновиков у коллекции нет), а для `services` черновики есть
 *     (`versions.drafts: true`) — копия молча игнорировала то, что коллекция
 *     умеет;
 *   - `projects` вдобавок читал документ с `depth: 1` и явным `select`,
 *     остальные — документ целиком.
 *
 * **2. Дубли: правило «собрать статические пути коллекции» было написано пять
 * раз** — теми же страницами-карточками.
 *
 * Теперь оба правила живут в одном месте —
 * `web/src/app/(frontend)/queries/collectionDoc.ts`. Механизм — в модуле,
 * **политика** (коллекция, черновик, глубина, выборка) — на месте вызова:
 * ровно так же, как набор ролей остаётся у вызывающего, а механизм проверки
 * живёт в `server/auth/requireRoles.ts`.
 *
 * **Маркеры копий — не имена функций, а признаки:**
 *
 *   - «документ по slug» — файл, который знает **фильтр по slug**
 *     (`where: { slug: { equals: … } }`), **`limit: 1`** и **`pagination: false`**
 *     то есть все три признака правила «взять ровно один документ коллекции по
 *     slug». Такой файл — либо место, где живёт правило, либо копия. Три
 *     признака вместе — существенно: у `api/vk-import/queue/[id]/publish` есть
 *     фильтр по slug и `limit: 1`, но нет `pagination: false` (это поиск
 *     *существующего* слага для проверки уникальности, другое правило), а у
 *     `api/admin/edit-target` — наоборот, своя выборка и обход контроля доступа;
 *   - «статические пути» — файл, который знает **`select` со полем `slug`**,
 *     **`limit: 1000`** и **`pagination: false`** то есть признаки «собрать
 *     список слагов коллекции для предсборки маршрутов».
 *
 * Оба маркера ищутся по **коду** (комментарии сняты) — иначе гарт ловил бы
 * сам себя: в докстрингах эти строки объясняются.
 *
 * **Приёмка — красный на откате:** откат любой из шести копий правила (или
 * возврат удалённого мёртвого кода) краснит **именно свой** тест.
 */

/* ─────────────────────── вспомогательное ─────────────────────── */

/**
 * Все исходники проекта — список считается **один раз на процесс**, на
 * импорте модуля: обход дерева на Windows дорог (`statSync` — узкое место),
 * и считать его внутри теста — значит тратить бюджет таймаута на файловую
 * систему. Тот же приём, что в `safe-maintenance-1387.int.spec.ts`.
 */
const ALL_SRC_FILES = srcFiles()

/**
 * Маркер копии «документ коллекции по slug».
 *
 * Три признака вместе: фильтр по slug, `limit: 1`, `pagination: false`.
 */
const buildsDocBySlug = (code: string): boolean =>
  /where:\s*\{\s*slug:\s*\{\s*equals/.test(code) &&
  /\blimit:\s*1\b/.test(code) &&
  /\bpagination:\s*false\b/.test(code)

/**
 * Маркер копии «статические пути коллекции».
 *
 * Три признака вместе: `select` со полем `slug`, `limit: 1000`,
 * `pagination: false`.
 */
const buildsStaticParams = (code: string): boolean =>
  /select:\s*\{[^}]*slug:\s*true/.test(code) &&
  /\blimit:\s*1000\b/.test(code) &&
  /\bpagination:\s*false\b/.test(code)

/** Файлы, где живут копии правила «документ по slug». */
const FILES_BUILDING_DOC_BY_SLUG = ALL_SRC_FILES.filter((file) => buildsDocBySlug(codeOf(file)))
  .map(relative)
  .sort()

/** Файлы, где живут копии правила «статические пути». */
const FILES_BUILDING_STATIC_PARAMS = ALL_SRC_FILES.filter((file) => buildsStaticParams(codeOf(file)))
  .map(relative)
  .sort()

/** Страницы-карточки: маршруты, которые показывают один документ коллекции. */
const CARD_PAGES = [
  'app/(frontend)/[slug]/page.tsx',
  'app/(frontend)/posts/[slug]/page.tsx',
  'app/(frontend)/events/[slug]/page.tsx',
  'app/(frontend)/services/[slug]/page.tsx',
  'app/(frontend)/shop/[slug]/page.tsx',
] as const

/* ─────────────────── мок БД: правило проверяется без базы ─────────────────── */

const h = vi.hoisted(() => ({
  findCalls: [] as Array<Record<string, unknown>>,
  docs: [] as unknown[],
  draftEnabled: false,
}))

// БД не нужна: правило проверяется на аргументах запроса. `@payload-config` и
// `payload` замоканы, чтобы тест не поднимал ни базу, ни Payload;
// `next/headers` — чтобы `draftMode()` отдавал управляемое состояние.
vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('payload', () => ({
  getPayload: async () => ({
    find: async (args: Record<string, unknown>) => {
      h.findCalls.push(args)
      return { docs: h.docs }
    },
  }),
}))
vi.mock('next/headers', () => ({
  draftMode: async () => ({ isEnabled: h.draftEnabled }),
}))

/* ───────────────────── 1. копий правила не осталось ───────────────────── */

describe('#0 — правило «документ коллекции по slug» объявлено в одном месте', () => {
  it('знают все три признака правила — только модуль, где оно живёт', () => {
    // **Маркер копии — признак, а не имя функции:** файл, который знает
    // фильтр по slug, `limit: 1` и `pagination: false` — то есть все три
    // признака правила «взять ровно один документ коллекции по slug». Такой
    // файл — либо место, где живёт правило, либо копия. Больше быть некому.
    expect(FILES_BUILDING_DOC_BY_SLUG).toEqual(['app/(frontend)/queries/collectionDoc.ts'])
  })

  it('страница-карточка сама в базу за документом не ходит', () => {
    // Второй край того же правила: если бы копия вернулась, страница снова
    // собрала бы запрос сама. Проверяем по **признаку** — «здесь нет прямого
    // обращения к Payload за документом».
    for (const page of CARD_PAGES) {
      expect(codeOf(join(SRC, page)), page).not.toContain('payload.find')
    }
  })
})

describe('#0 — правило «статические пути коллекции» объявлено в одном месте', () => {
  it('знают все три признака правила — только модуль, где оно живёт', () => {
    // **Маркер копии — признак:** файл, который знает `select` со полем
    // `slug`, `limit: 1000` и `pagination: false` — признаки «собрать список
    // слагов коллекции для предсборки маршрутов».
    expect(FILES_BUILDING_STATIC_PARAMS).toEqual(['app/(frontend)/queries/collectionDoc.ts'])
  })
})

/* ─────────────────── 2. поведение прежнее, один в один ─────────────────── */

describe('#0 — общее правило даёт те же аргументы, что и прежние копии', () => {
  it('чистая функция собирает запрос ровно как прежние копии', async () => {
    const { docBySlugFindArgs } = await import('@/app/(frontend)/queries/collectionDoc')

    // `pages` / `posts` / `events` — прежние копии читали черновик по
    // `draftMode()` и обходили контроль доступа ровно в режиме предпросмотра.
    expect(docBySlugFindArgs({ collection: 'pages', drafts: true }, { slug: 'a', draft: true })).toEqual({
      collection: 'pages',
      draft: true,
      limit: 1,
      overrideAccess: true,
      pagination: false,
      where: { slug: { equals: 'a' } },
    })

    // `services` / `products` — прежние копии **не читали** `draftMode()` и
    // жёстко брали опубликованное.
    expect(
      docBySlugFindArgs({ collection: 'services', drafts: false }, { slug: 'b', draft: false }),
    ).toEqual({
      collection: 'services',
      draft: false,
      limit: 1,
      overrideAccess: false,
      pagination: false,
      where: { slug: { equals: 'b' } },
    })

    // `projects` — прежняя копия брала документ с `depth: 1` и явным `select`.
    expect(
      docBySlugFindArgs(
        { collection: 'projects', drafts: true, depth: 1, select: { title: true } },
        { slug: 'c', draft: true },
      ),
    ).toEqual({
      collection: 'projects',
      draft: true,
      limit: 1,
      overrideAccess: true,
      pagination: false,
      where: { slug: { equals: 'c' } },
      depth: 1,
      select: { title: true },
    })
  })

  it('запрос уходит в базу с теми же аргументами, что и прежняя копия', async () => {
    const { makeDocBySlugQuery } = await import('@/app/(frontend)/queries/collectionDoc')

    h.draftEnabled = true
    h.docs = [{ id: 1, title: 'Гоньба' }]
    h.findCalls.length = 0

    const query = makeDocBySlugQuery({ collection: 'pages', drafts: true })
    const doc = await query({ slug: 'o-gonbe' })

    expect(doc).toEqual({ id: 1, title: 'Гоньба' })
    expect(h.findCalls.length).toBeGreaterThan(0)
    expect(h.findCalls.at(-1)).toEqual({
      collection: 'pages',
      draft: true,
      limit: 1,
      overrideAccess: true,
      pagination: false,
      where: { slug: { equals: 'o-gonbe' } },
    })
  })

  it('«документа нет» — это null, а не исключение', async () => {
    const { makeDocBySlugQuery } = await import('@/app/(frontend)/queries/collectionDoc')

    h.docs = []
    h.findCalls.length = 0

    const query = makeDocBySlugQuery({ collection: 'posts', drafts: true })
    expect(await query({ slug: 'net-takogo' })).toBeNull()
    expect(h.findCalls.length).toBeGreaterThan(0)
  })

  it('режим предпросмотра НЕ влияет на `services` и `products` — как и раньше', async () => {
    // Расхождение копий **сохранено как есть**: у `services` и `products`
    // черновик был недостижим. Выравнивать это молча нельзя — это смена
    // видимого поведения, а решение — за владельцем.
    const { makeDocBySlugQuery } = await import('@/app/(frontend)/queries/collectionDoc')

    h.draftEnabled = true
    h.docs = [{ id: 2 }]
    h.findCalls.length = 0

    const service = makeDocBySlugQuery({ collection: 'services', drafts: false })
    await service({ slug: 'usluga' })

    expect(h.findCalls.at(-1)).toEqual({
      collection: 'services',
      draft: false,
      limit: 1,
      overrideAccess: false,
      pagination: false,
      where: { slug: { equals: 'usluga' } },
    })

    const product = makeDocBySlugQuery({ collection: 'products', drafts: false })
    await product({ slug: 'tovar' })

    expect(h.findCalls.at(-1)).toEqual({
      collection: 'products',
      draft: false,
      limit: 1,
      overrideAccess: false,
      pagination: false,
      where: { slug: { equals: 'tovar' } },
    })
  })

  it('`projects` читает документ с той же глубиной и той же выборкой полей', async () => {
    const { makeDocBySlugQuery } = await import('@/app/(frontend)/queries/collectionDoc')

    h.draftEnabled = false
    h.docs = [{ id: 3 }]
    h.findCalls.length = 0

    const select = { title: true, slug: true }
    const query = makeDocBySlugQuery({ collection: 'projects', drafts: true, depth: 1, select })
    await query({ slug: 'proekt' })

    expect(h.findCalls.at(-1)).toEqual({
      collection: 'projects',
      draft: false,
      limit: 1,
      overrideAccess: false,
      pagination: false,
      where: { slug: { equals: 'proekt' } },
      depth: 1,
      select,
    })
  })
})

describe('#0 — статические пути собираются прежним способом', () => {
  it('аргументы запроса прежние (limit 1000, pagination false, select по slug)', async () => {
    const { staticParamsFindArgs } = await import('@/app/(frontend)/queries/collectionDoc')

    expect(staticParamsFindArgs({ collection: 'posts' })).toEqual({
      collection: 'posts',
      draft: false,
      limit: 1000,
      overrideAccess: false,
      pagination: false,
      select: { slug: true },
    })
  })

  it('слаг `home` в статические пути страниц не попадает — как и раньше', async () => {
    const { collectionStaticParams } = await import('@/app/(frontend)/queries/collectionDoc')

    h.docs = [{ slug: 'o-gonbe' }, { slug: 'home' }, { slug: 'about' }]
    h.findCalls.length = 0

    expect(await collectionStaticParams({ collection: 'pages', exclude: ['home'] })).toEqual([
      { slug: 'o-gonbe' },
      { slug: 'about' },
    ])
    expect(h.findCalls.at(-1)).toEqual({
      collection: 'pages',
      draft: false,
      limit: 1000,
      overrideAccess: false,
      pagination: false,
      select: { slug: true },
    })
  })

  it('без исключений в статические пути попадает всё', async () => {
    const { collectionStaticParams } = await import('@/app/(frontend)/queries/collectionDoc')

    h.docs = [{ slug: 'a' }, { slug: 'b' }]

    expect(await collectionStaticParams({ collection: 'events' })).toEqual([
      { slug: 'a' },
      { slug: 'b' },
    ])
  })
})

/* ─────────────────── 3. мёртвый код убран ─────────────────── */

describe('#0 — мёртвый код убран', () => {
  it('helpers/serverScope.ts больше не отдаёт вторую точку входа в sourceTree', () => {
    // Раньше стоял ре-экспорт `export { SRC, codeOf, read, relative, srcFiles,
    // stripComments, walk } from './sourceTree'` — ни один тест эти имена оттуда
    // не брал (все берут из `sourceTree` напрямую), то есть модуль отдавал
    // вторую точку входа в то же самое.
    const code = codeOf(join(__dirname, 'helpers', 'serverScope.ts'))
    expect(code).not.toMatch(/export\s*\{[^}]*\}\s*from\s*['"]\.\/sourceTree['"]/)
  })

  it('HeaderThemeSetter больше не отдаёт мёртвый дефолтный экспорт', () => {
    // Раньше стоял `export default HeaderThemeSetter` — дубль именованного
    // экспорта. Все пять мест, которые ставят тему шапке, берут именованную
    // форму; дефолтный импорт не используется нигде.
    const code = codeOf(join(SRC, 'providers', 'HeaderTheme', 'HeaderThemeSetter.tsx'))
    expect(code).not.toMatch(/export\s+default\s+HeaderThemeSetter/)
    expect(code).toMatch(/export const HeaderThemeSetter/)
  })

  it('дефолтным импортом HeaderThemeSetter не берёт никто', () => {
    // Пока жил дефолтный экспорт, его можно было импортировать где угодно — и
    // это молча работало бы. Теперь форма импорта только именованная.
    const defaultImporters = ALL_SRC_FILES.filter((file) =>
      /import\s+HeaderThemeSetter\s+from/.test(codeOf(file)),
    )
      .map(relative)
      .sort()

    expect(defaultImporters).toEqual([])
  })
})
