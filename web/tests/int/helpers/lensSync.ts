import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Гейт «линза совпадает с кодом» — правило в одном месте.
 *
 * **Зачем.** Правило «изменился проект — изменилась линза» (`AGENTS.md` → «Система мозга
 * проекта») объявлено обязательным, но исполняется человеком, а человек забывает. Класс
 * дефекта, который ловит этот гейт, ровно тот, ради которого правило и писалось:
 *
 * 1. **Путь из линзы не существует.** Модуль переехал или переименован, а карта осталась
 *    прежней: читатель линзы идёт по несуществующему пути и решает, что модуля нет.
 * 2. **Подсистема появилась, а в линзе её нет.** Новая подсистема не описана — карта молча
 *    устаревает. Это самый частый исход: код меняют чаще, чем документ.
 *
 * Намеренно **не** проверяем, что описание модуля верно по смыслу, — это читается глазами.
 * Здесь ловится расхождение формы: путь ↔ код, подсистема ↔ линза.
 *
 * **Почему два уровня, а не всё дерево.** Линза описывает подсистемы, а не каждый файл:
 * в `web/src/components/` сорок каталогов, и линза перечисляет их по надобности, а не все.
 * Уровни взяты те же, что и в дереве репозитория в самой линзе: `web/src/*` и
 * `web/src/server/*`.
 *
 * **Модуль намеренно без vitest и без зависимостей:** его берёт и гейт, и обычные скрипты.
 */

/** Линза проекта — документ «как устроено сейчас» (`AGENTS.md` → «Линза»). */
export const LENS_FILE = 'docs/PROJECT_STATE.md'

/**
 * Корни репозитория: токен, который начинается с одного из них, — путь **этого**
 * репозитория. Всё остальное (маршруты сайта, внутренние пути пакетов, адреса чужих
 * репозиториев) — не путь проекта, и проверять его нечего.
 */
const REPO_PREFIXES = [
  '.claude/',
  '.codex/',
  '.github/',
  'deploy/',
  'docs/',
  'mailbox/',
  'scripts/',
  'web/',
]

/**
 * Базы, относительно которых линза пишет сокращённые пути.
 *
 * Линза — документ для человека, и человек пишет `server/auth/roles.ts` там, где файл
 * лежит `web/src/server/auth/roles.ts`. Базы перечислены явно, а не «как-нибудь найдём»:
 * правило, которое ищет путь по всему дереву, однажды найдёт **чужой** файл с тем же
 * именем и объявит линзу правой.
 */
const SHORTHAND_BASES = [
  '',
  'web/',
  'web/src/',
  'web/src/app/',
  'web/src/app/(frontend)/',
  'web/src/providers/Theme/',
  'deploy/systemd/',
]

/**
 * Подсистемы, которые обязаны быть описаны в линзе: два уровня, как в дереве репозитория
 * в самой линзе (`web/src/*` и `web/src/server/*`).
 */
const SUBSYSTEM_SCOPES = ['web/src', 'web/src/server'] as const

/** Символы, по которым токен — не путь: глоб, шаблон, SQL, HTTP-метод, команда. */
const NOISE = /[ "'`%*=;<>{}|$?*\\]/

/** Глоб в конце пути (`docs/mind/runs/*.md`) — это каталог, а не файл. */
const GLOB_TAIL = /^(.*)\/\*+(\.\w+)?$/

/** Дата в виде пути (`09/12/2026`) — не путь. */
const DATE_LIKE = /^\d+\/\d+\/\d+$/

/**
 * Похожий на путь кусок текста: буквы, цифры и служебные знаки пути, хотя бы одна «/».
 *
 * Знаки `*` и `[]` входят намеренно: глоб (`docs/mind/runs/*.md`) и имя каталога
 * Next (`app/(frontend)/projects/[slug]`) — это тоже пути, и без них проверка молчала бы
 * на самых обычных упоминаниях.
 *
 * Буквы — **любые**, не только латинские: в проекте есть файлы с русскими именами, и
 * гейт, который их не видит, проверяет не всё.
 */
const PATH_LIKE = /[\p{L}\p{N}_.@+()[\]*-]+(?:\/[\p{L}\p{N}_.@+()[\]*-]*)+/gu

/**
 * Имена зависимостей: внутренний путь пакета (`next/headers`, `react/cjs/…`) — не путь
 * репозитория, и требовать его существования бессмысленно.
 */
const dependencyNames = (root: string): ReadonlySet<string> => {
  const pkg = JSON.parse(readFileSync(join(root, 'web/package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})])
}

/**
 * Токены-пути линзы.
 *
 * Читаются два вида кода: **встроенный** (обратные кавычки) и **ограждённые блоки** — там
 * лежит дерево репозитория, где подсистемы перечислены списком (`hooks/, access/, fields/,
 * blocks/`). Без второго источника половина подсистем не попадает в проверку, и гейт
 * молчит там, где должен краснеть.
 *
 * @param markdown текст линзы
 * @param withFenced читать ли ограждённые блоки (дерево репозитория)
 */
const pathTokens = (markdown: string, withFenced: boolean): string[] => {
  const spans: string[] = []
  for (const match of markdown.matchAll(/`([^`\n]+)`/g)) spans.push(match[1] ?? '')
  if (withFenced) {
    for (const match of markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) spans.push(match[1] ?? '')
  }
  const tokens: string[] = []
  for (const span of spans) {
    for (const match of span.matchAll(PATH_LIKE)) tokens.push(match[0])
  }
  return tokens
}

/**
 * Токен — путь этого репозитория?
 *
 * Отсеиваются: маршруты сайта (`/api/health`), адреса чужих репозиториев (`../brain_matrica/`),
 * домашние пути (`~/.ssh/`), npm-скоупы (`@payloadcms/next`), внутренние пути пакетов
 * (`next/headers`), глобы и шаблоны (`docs/mind/runs/<YYYY-MM-DD>-<slug>.md`), даты
 * (`09/12/2026`).
 */
const isRepoPath = (token: string, dependencies: ReadonlySet<string>): boolean => {
  if (!token.includes('/')) return false
  if (NOISE.test(token)) return false
  if (token.startsWith('/') || token.startsWith('..') || token.startsWith('~') || token.startsWith('@')) {
    return false
  }
  if (DATE_LIKE.test(token)) return false
  if (dependencies.has(token.split('/')[0] ?? '')) return false
  return REPO_PREFIXES.some((prefix) => token.startsWith(prefix))
}

/**
 * Пути, упомянутые в линзе, которых нет в дереве.
 *
 * Проверяется только **встроенный** код (обратные кавычки) и только то, что линза
 * называет **от корня репозитория** (см. `REPO_PREFIXES`).
 *
 * **Почему не дерево репозитория (ограждённый блок).** В нём есть и локальные, и
 * генерируемые пути (`payload-types.ts` — auto-generated, `.claude/worktrees/` — НЕ в git):
 * на машине владельца они есть, в чистом checkout CI — нет, и проверка «существует» дала бы
 * **разный ответ в разных местах**. Оговорка про дерево честная: дерево — список для
 * глаза, а канонические места модулей линза пишет встроенным кодом.
 *
 * Сокращённые пути в прозе (`server/auth/roles.ts`) не разбираются: однозначно отличить их
 * от маршрута сайта или пути пакета нельзя — см. `SHORTHAND_BASES`.
 */
export const missingLensPaths = (root: string, markdown: string): string[] => {
  const dependencies = dependencyNames(root)
  const missing = new Set<string>()
  for (const token of pathTokens(markdown, false)) {
    if (!isRepoPath(token, dependencies)) continue
    const path = token.replace(/\/+$/, '')
    if (!existsSync(join(root, path))) missing.add(path)
  }
  return [...missing].sort()
}

/**
 * Пути, о которых говорит линза: токен, разрешённый относительно известных баз.
 *
 * Глоб в конце пути означает каталог (`docs/mind/runs/*.md` → `docs/mind/runs`), а не файл.
 */
const mentionedPaths = (root: string, markdown: string): Set<string> => {
  const mentioned = new Set<string>()
  for (const token of pathTokens(markdown, true)) {
    const glob = GLOB_TAIL.exec(token)
    const path = (glob ? glob[1] ?? '' : token).replace(/\/+$/, '')
    if (!path) continue
    if (!glob && NOISE.test(token)) continue
    if (path.startsWith('/') || path.startsWith('..')) continue
    for (const base of SHORTHAND_BASES) {
      const candidate = base + path
      if (existsSync(join(root, candidate))) {
        mentioned.add(candidate)
        break
      }
    }
  }
  return mentioned
}

/** Каталоги подсистем в дереве — из дерева, а не из списка: новая папка входит сама. */
const subsystemDirs = (root: string): string[] => {
  const dirs: string[] = []
  for (const scope of SUBSYSTEM_SCOPES) {
    for (const entry of readdirSync(join(root, scope), { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(`${scope}/${entry.name}`)
    }
  }
  return dirs
}

/**
 * Подсистемы кода, о которых линза не говорит.
 *
 * **Родитель не засчитывается:** токен `server` описывает папку `web/src/server`, а не все
 * её подсистемы. Иначе гейт молчал бы ровно там, где молчать нельзя: одна папка верхнего
 * уровня закрыла бы весь уровень под ней.
 */
export const undescribedSubsystems = (root: string, markdown: string): string[] => {
  const mentioned = mentionedPaths(root, markdown)
  const paths = [...mentioned]
  return subsystemDirs(root).filter(
    (dir) => !paths.some((path) => path === dir || path.startsWith(`${dir}/`)),
  )
}

/** Отчёт гейта: расхождения линзы и кода. */
export type LensReport = {
  missingPaths: string[]
  undescribedSubsystems: string[]
}

/**
 * Проверка линзы — одна функция, чтобы гарт и ручной прогон считали **одно и то же**.
 */
export const checkLens = (root: string, markdown: string): LensReport => ({
  missingPaths: missingLensPaths(root, markdown),
  undescribedSubsystems: undescribedSubsystems(root, markdown),
})
