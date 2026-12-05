import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

/**
 * Область «серверного кода» для гартов-обходов — **одно место на проект**.
 *
 * **Почему это не просто список каталогов.** Правила проекта, которые
 * проверяются обходом исходников («ответ, который выбрасывают, надо освободить»,
 * «обращение к внешнему сервису — с пределом ожидания»), живут в **серверном**
 * коде: их `fetch` держит сокет, их отказ виден в логах сервера. Но серверный
 * код **не равен** каталогу `server/`: модуль в `utilities/`, который тянет
 * `next/headers`, исполняется в Node точно так же.
 *
 * Именно на этом расходились гарты: обход смотрел только
 * `server/`, `app/api/`, `app/yadisk-api/`, `endpoints/` — и дефект в
 * `utilities/getMeUser.ts` (выброшенное тело ответа + отсутствие предела
 * ожидания) остался **невидимым**, при том что гарт был честно зелёный.
 * Урок: **область проверки должна совпадать с областью действия правила.**
 *
 * **Определение:** файл серверный, если он лежит в серверном корне **или**
 * тянет серверный рантайм Next.
 */

export const SRC = join(__dirname, '..', '..', '..', 'src')

export const walk = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...walk(full))
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full)
  }
  return found
}

/**
 * Убирает комментарии, чтобы гарт смотрел на **код**, а не на текст.
 *
 * Без этого гарт ловил бы сам себя: в докстрингах объясняется, какие правила
 * были до правки, — и это выглядело бы как нарушение. Комментарий — не
 * правило; правило — то, что исполняется.
 */
export const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

export const read = (file: string) => readFileSync(file, 'utf8')

export const relative = (file: string) => relativePath(SRC, file).split(/[\\/]/).join('/')

export const files = walk(SRC)

/**
 * Корни, где код заведомо исполняется в Node.
 */
export const SERVER_ROOTS = ['server', 'app/api', 'app/yadisk-api', 'endpoints']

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

export const isServerFile = (rel: string, code: string): boolean =>
  SERVER_ROOTS.some((root) => rel.startsWith(`${root}/`)) ||
  SERVER_RUNTIME_MARKERS.some((marker) => marker.test(code))

/** Все серверные файлы проекта — область обхода гартов. */
export const serverFiles = files.filter((file) =>
  isServerFile(relative(file), stripComments(read(file))),
)
