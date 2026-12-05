import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

/**
 * Обход дерева исходников — **одно место на проект**.
 *
 * **Почему.** Правило «как обойти дерево исходников» было написано **16 раз**:
 * в `tests/int/helpers/serverScope.ts` и ещё в пятнадцати тестовых файлах
 * (`audit-2026-10-18-invariants`, `no-google-fonts-build-dependency`,
 * `safe-maintenance-{1054,1125,1141,1171,1185,1246,1265,1301,1317,437,872,
 * 872-sitemap-guards,893-guards,907-redirect-cache-guards}`). Копии **уже
 * разошлись**:
 *
 *   - две сигнатуры: `walk(dir)` и `walk(dir, out)`;
 *   - четыре набора расширений: `.ts|.tsx`, `.ts|.tsx|.css|.scss|.js|.jsx|.mjs`,
 *     `.ts|.tsx|.cjs|.mjs|.js`, `.ts|.tsx|.mjs`;
 *   - в двух копиях пропуск `node_modules`/`.next`, в остальных — нет;
 *   - в одной копии то же самое названо `filesUnder`, а не `walk`.
 *
 * То есть «обойти дерево» — это уже не одна операция, а несколько разных, и
 * правило может разъехаться снова: правка расширений в одной копии не
 * доедет до остальных. Ровно тот класс, что канон проекта называет «две
 * реализации одного и того же».
 *
 * **Что здесь.** Обход, чтение, относительный путь и снятие комментариев —
 * всё в одном модуле. Набор расширений задаёт **вызывающий** (аргументом),
 * потому что это и есть различие между копиями: гарту карт нужен `.cjs`
 * (`siteFacts.cjs`), гарту TypeScript — нет.
 *
 * **Почему список файлов и код — ленивые.** Обход дерева и чтение всех
 * исходников — работа не бесплатная (на Windows `statSync` дорог), а тестовых
 * файлов, которые берут этот модуль, — больше десятка. Если бы список файлов
 * и код считались **на импорте** модуля, каждый тестовый файл платил бы за
 * обход и чтение всего дерева — даже если ему нужен один каталог. Замер
 * 05.12 (промт КАРМАНА #1366): после прямого переноса копий в общий модуль
 * полный прогон инт-тестов вырос с 39 с до 57 с, и два теста на границе
 * таймаута (5000 мс) стали красными. Поэтому: **считаем по требованию и
 * запоминаем** — список один раз на процесс, код файла один раз на файл.
 *
 * Модуль намеренно без vitest и без зависимостей: его берут и гарты, и
 * обычные скрипты.
 */

/** Корень исходников: `web/src`. */
export const SRC = join(__dirname, '..', '..', '..', 'src')

/** Расширения по умолчанию — TypeScript-исходники проекта. */
export const TS_EXTENSIONS = ['.ts', '.tsx'] as const

/** Расширения всех файлов-исходников, которые читает сборка и конфиг. */
export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.cjs', '.mjs', '.js'] as const

/** Каталоги, которые не обходятся (сгенерированное и зависимости). */
const SKIP_DIRS = new Set(['node_modules', '.next'])

const matchesExtension = (entry: string, extensions: readonly string[]) =>
  extensions.some((extension) => entry.endsWith(extension))

/**
 * Список файлов под каталогом (рекурсивно).
 *
 * @param dir        корневой каталог обхода
 * @param extensions какие расширения считать исходниками (по умолчанию — TS)
 */
export const walk = (dir: string, extensions: readonly string[] = TS_EXTENSIONS): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...walk(full, extensions))
    else if (matchesExtension(entry, extensions)) found.push(full)
  }
  return found
}

let filesCache: string[] | null = null

/** Все TypeScript-исходники проекта — список абсолютных путей (считается один раз). */
export const srcFiles = (): string[] => {
  if (!filesCache) filesCache = walk(SRC)
  return filesCache
}

/** Прочитать файл как текст. */
export const read = (file: string): string => readFileSync(file, 'utf8')

/** Путь относительно `web/src` — единый вид «a/b/c» на Windows и на CI. */
export const relative = (file: string): string =>
  relativePath(SRC, file).split(/[\\/]/).join('/')

/**
 * Убирает комментарии, чтобы гарт смотрел на **код**, а не на текст.
 *
 * Без этого гарт ловил бы сам себя: в докстрингах объясняется, какие правила
 * были до правки, — и это выглядело бы как нарушение. Комментарий — не
 * правило; правило — то, что исполняется.
 */
export const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

const codeCache = new Map<string, string>()

/**
 * Код файла **без комментариев** — читается и чистится один раз на файл.
 *
 * Общий кэш на модуль: и область обхода (`helpers/serverScope.ts`), и сами
 * проверки правил (`helpers/serverRules.ts`) берут код отсюда, поэтому файл
 * читается и парсится один раз, а не по разу на каждое правило.
 */
export const codeOf = (file: string): string => {
  const cached = codeCache.get(file)
  if (cached !== undefined) return cached
  const code = stripComments(read(file))
  codeCache.set(file, code)
  return code
}
