import { join } from 'node:path'

import { SRC, codeOf, relative, srcFiles } from './sourceTree'

// Раньше здесь стоял ре-экспорт `export { SRC, codeOf, read, relative, srcFiles,
// stripComments, walk } from './sourceTree'` — **мёртвый**: ни один тест не
// импортировал эти имена отсюда (все берут их из `./sourceTree` напрямую), то
// есть модуль просто отдавал вторую точку входа в то же самое. Удалён как
// дублирующий экспорт — сам обход дерева живёт в `sourceTree.ts`.

/**
 * Область «серверного кода» для гартов-обходов — **одно место на проект**.
 *
 * **Почему это не список каталогов.** Правила проекта, которые проверяются
 * обходом исходников («ответ, который выбрасывают, надо освободить», «обращение
 * к внешнему сервису — с пределом ожидания»), живут в **серверном** коде: их
 * `fetch` держит сокет, их отказ виден в логах сервера. Но серверный код
 * **не равен** каталогу `server/`: модуль в `utilities/`, который тянет
 * `next/headers`, исполняется в Node точно так же.
 *
 * **Что было сломано (промт КАРМАНА #1366).** Область определялась
 * **эвристикой по каталогам**: `server/`, `app/api/`, `app/yadisk-api/`,
 * `endpoints/` — плюс файлы, в импортах которых есть маркер серверного
 * рантайма Next (`next/headers`, `next/server`, `next/cache`). Замер на
 * текущем дереве: **106 файлов из 426**. То есть гарт смотрел на **четверть**
 * кода, который эти правила вообще касаются, и был честно зелёный.
 *
 * За пределами области оставалось:
 *
 *   - **серверные компоненты Next** (`app/(frontend)/…/page.tsx`,
 *     `app/(payload)/…/route.ts`) — по умолчанию это серверный код;
 *   - **сторона Payload** (`payload.config.ts`, `instrumentation.ts`,
 *     `collections/`, `globals/`, `hooks/`, `search/`, `seo/`);
 *   - **общие модули**, которые на сервере исполняются, но не тянут маркер
 *     Next (`utilities/withRetry.ts`, `utilities/slugParam.ts`,
 *     `utilities/getURL.ts` и другие).
 *
 * Это ровно тот класс, что закрыт в #1352 («область гарта ≠ область
 * дефекта»), только на уровень выше: там область расширили от каталогов к
 * «каталог **или** маркер рантайма» — и этого всё равно не хватило, потому
 * что Next-серверный компонент **не обязан** ничего такого импортировать.
 *
 * **Как область определяется теперь.** По **графу импортов** от настоящих
 * серверных корней:
 *
 *   1. корни — `payload.config.ts`, `instrumentation.ts`, `server/`,
 *      `app/api/`, `app/yadisk-api/`, `endpoints/` и серверные компоненты Next
 *      (`app/…/{page,layout,route}.{ts,tsx}` **без** директивы `'use client'`);
 *   2. обход идёт по импортам; **клиентская граница `'use client'` останавливает
 *      обход** — это ровно то, как Next собирает бандл: всё, что импортирует
 *      клиентский модуль, само клиентское.
 *
 * Замер на текущем дереве: **291 файл из 426** — строгое надмножество прежней
 * области (ни один файл из неё не выпал), при этом клиентские модули
 * (`utilities/me.ts`, `utilities/saveViaApi.ts`, `utilities/mediaUpload.ts`,
 * `components/Lenta/ugcClient.ts`) **остались вне** — они живут в общих папках,
 * но `'use client'` до них не дотягивается, а тянут их только клиентские
 * компоненты.
 */

/**
 * Прежняя область — по каталогам и маркерам рантайма.
 *
 * Оставлена **как эталон**: гарт #1366 проверяет, что новая область —
 * строгое надмножество прежней, то есть расширение не отняло у гартов их
 * зубы (а только добавило).
 */
export const LEGACY_SERVER_ROOTS = ['server', 'app/api', 'app/yadisk-api', 'endpoints']

/**
 * Маркеры **серверного** рантайма Next.
 *
 * `next/navigation` — НЕ маркер: его импортируют и клиентские компоненты
 * (`useRouter`, `usePathname`). А `next/headers`, `next/server` и `next/cache`
 * доступны только серверному коду.
 */
export const SERVER_RUNTIME_MARKERS = [
  /from ['"]next\/headers['"]/,
  /from ['"]next\/server['"]/,
  /from ['"]next\/cache['"]/,
]

/** Клиентский модуль — директива `'use client'` в начале файла. */
const CLIENT_DIRECTIVE = /^\s*(['"])use client\1\s*;?/m

const isClientModule = (rel: string): boolean =>
  CLIENT_DIRECTIVE.test(codeOf(join(SRC, rel)))

/** Относительные пути всех исходников — карта для разрешения импортов. */
const allRels = new Set(srcFiles().map(relative))

/**
 * Прежняя область (каталоги + маркеры рантайма) — для сверки с новой.
 */
export const legacyServerFiles = srcFiles().filter((file) => {
  const rel = relative(file)
  return (
    LEGACY_SERVER_ROOTS.some((root) => rel.startsWith(`${root}/`)) ||
    SERVER_RUNTIME_MARKERS.some((marker) => marker.test(codeOf(file)))
  )
})

/** Импорты модуля: `import … from '…'`, `export … from '…'`, `import '…'`. */
const IMPORT_RE = /(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]/g

/**
 * Спецификаторы импортов модуля.
 *
 * Импорты **типов** (`import type … from`) стираются при сборке — такой модуль
 * в рантайме не участвует, и тянуть его в область нельзя: это была бы ложь
 * про исполняемый код.
 */
const importsOf = (rel: string): string[] => {
  const code = codeOf(join(SRC, rel))
  const specifiers: string[] = []
  IMPORT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = IMPORT_RE.exec(code))) {
    if (match[2]) continue // импорт типа — стирается при сборке
    specifiers.push(match[3] as string)
  }
  return specifiers
}

/** Каталог файла — часть относительного пути без имени. */
const dirOf = (rel: string): string => rel.split('/').slice(0, -1).join('/')

/**
 * Разрешить спецификатор импорта в файл проекта (`.ts`/`.tsx`).
 *
 * Разрешение идёт **по карте файлов**, а не по файловой системе: обход дерева
 * уже знает все файлы, а `statSync` на Windows дорог (замер 05.12: 16 тестовых
 * файлов × обход дерева — это секунды полного прогона инт-тестов).
 */
const resolveSpecifier = (fromRel: string, specifier: string): string | null => {
  if (!specifier.startsWith('@/') && !specifier.startsWith('.')) return null

  let base: string
  if (specifier.startsWith('@/')) {
    base = specifier.slice(2)
  } else {
    const parts = dirOf(fromRel).split('/').filter(Boolean)
    let rest = specifier
    let up = 0
    while (rest.startsWith('../')) {
      rest = rest.slice(3)
      up += 1
    }
    const dir = parts.slice(0, Math.max(0, parts.length - up)).join('/')
    const bare = rest.startsWith('./') ? rest.slice(2) : rest
    base = dir ? `${dir}/${bare}` : bare
  }

  for (const tail of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (allRels.has(tail)) return tail
  }
  return null
}

/** Корни, от которых код точно исполняется в Node. */
export const isServerRoot = (rel: string): boolean => {
  if (LEGACY_SERVER_ROOTS.some((root) => rel.startsWith(`${root}/`))) return true
  if (rel === 'payload.config.ts' || rel === 'instrumentation.ts') return true
  // Next App Router: `page`/`layout`/`route` — серверный код по умолчанию.
  if (
    rel.startsWith('app/') &&
    /(?:^|\/)(?:page|layout|route)\.(?:ts|tsx)$/.test(rel) &&
    !isClientModule(rel)
  ) {
    return true
  }
  return false
}

/**
 * Все серверные файлы проекта — по графу импортов от серверных корней.
 *
 * Обход останавливается на клиентской границе `'use client'`: всё, что
 * импортирует клиентский модуль, само клиентское (ровно так же собирает
 * бандл Next).
 */
const collectServerRels = (): Set<string> => {
  const serverRels = new Set<string>()
  const queue: string[] = []

  for (const rel of allRels) {
    if (!isServerRoot(rel)) continue
    serverRels.add(rel)
    queue.push(rel)
  }

  while (queue.length) {
    const rel = queue.shift() as string
    for (const specifier of importsOf(rel)) {
      const target = resolveSpecifier(rel, specifier)
      if (!target || serverRels.has(target)) continue
      if (isClientModule(target)) continue // клиентская граница
      serverRels.add(target)
      queue.push(target)
    }
  }

  return serverRels
}

const serverRels = collectServerRels()

/** Все серверные файлы проекта — область обхода гартов. */
export const serverFiles = srcFiles().filter((file) => serverRels.has(relative(file)))

/** Те же файлы, но относительными путями — для сообщений гартов. */
export const serverFileRels = serverFiles.map(relative)
