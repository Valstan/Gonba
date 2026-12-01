/**
 * Пути Яндекс.Диска — разбор и сравнение в одном месте.
 *
 * **Почему отдельный модуль.** Правило «родительская папка пути» было написано
 * дважды и одинаково: в серверных обработчиках Я.Диска
 * (`server/endpoints/yadisk/list-actions.ts`) и в админском UI
 * (`components/YandexDiskManager`). Копии разъезжаются при правке любой из них,
 * а считают они одно и то же — поэтому источник правды один, и берут его и
 * сервер, и клиент.
 *
 * **Без `server-only` и без node-зависимостей.** Модуль импортируется и
 * клиентским компонентом (`'use client'`), поэтому он должен оставаться
 * пригодным для клиентского бандла — ровно как `utilities/ui.ts` и
 * `utilities/getURL.ts`.
 *
 * **Зачем ещё `normalizeDiskPath`.** Путь в БД (`media.yandexPath`) приходит от
 * самого Диска и всегда имеет вид `/фото/файл.jpg`: с ведущим слэшем и без
 * хвостового. Путь из запроса — произвольная строка: `'/фото/'`, `'фото'`,
 * `'disk:/фото'`. Сравнивать их «как есть» нельзя: `'фото/файл.jpg'.startsWith('фото')`
 * истинно, а такой путь в БД не лежит. Раньше это расхождение молча оставляло
 * медиатеку с неверным путём (запись в БД не обновлялась), поэтому приведение
 * пути к общему виду — тоже «разбор в одном месте», а не отдельная функция
 * на каждое место.
 */

/**
 * Привести путь к виду, в котором он лежит в БД: с ведущим слэшем и без
 * хвостового.
 *
 * `'/photos/'` → `'/photos'`, `'photos'` → `'/photos'`, `'/'` → `'/'`,
 * `''` → `'/'`.
 */
export const normalizeDiskPath = (path: string): string => {
  const raw = typeof path === 'string' ? path.trim() : ''
  if (!raw) return '/'
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  const withoutTail = withSlash.replace(/\/+$/, '')
  return withoutTail === '' ? '/' : withoutTail
}

/**
 * Префикс «внутри папки» — корневой путь со слэшем на конце.
 *
 * `folderPrefix('/photos')` → `'/photos/'`, `folderPrefix('/photos/')` → `'/photos/'`,
 * `folderPrefix('/')` → `'/'` (корень — это «всё, что ниже корня», а не `'//'`).
 *
 * Сравнение с таким префиксом отсекает ложные срабатывания, которые даёт
 * `startsWith(folder)` на значении без слеша (`'/photos-old/a.jpg'` проходит
 * проверку `startsWith('/photos')`).
 */
export const folderPrefix = (folder: string): string => {
  const root = normalizeDiskPath(folder)
  return root === '/' ? '/' : `${root}/`
}

/**
 * Лежит ли путь ВНУТРИ папки: `'/photos/a.jpg'` внутри `'/photos'` → `true`.
 *
 * Сравнение строгое, по границе `'/'`: `'/photos-old/a.jpg'` внутри `'/photos'`
 * → `false`. Это ровно то сравнение, которое нужно для «файл лежит в этой
 * папке», и оно не зависит от того, как именно отфильтрована выборка.
 */
export const isPathUnderFolder = (path: string, folder: string): boolean => {
  if (!path) return false
  return path.startsWith(folderPrefix(folder))
}

/**
 * Перенос пути из одной папки в другую: `'/photos/a.jpg'` из `'/photos'` в
 * `'/archive'` → `'/archive/a.jpg'`.
 *
 * **Корень обрабатывается отдельно.** Наивная склейка `to + path.slice(from)`:
 *   - из корня (`from = '/'`) дала бы `'/archivephotos/a.jpg'` — без слеша;
 *   - в корень (`to = '/'`) дала бы `'//a.jpg'`.
 * То есть и то и другое — путь, которого на Диске нет.
 */
export const movePathBetweenFolders = (path: string, from: string, to: string): string => {
  const fromRoot = normalizeDiskPath(from)
  const toRoot = normalizeDiskPath(to)
  const suffix = fromRoot === '/' ? path : path.slice(fromRoot.length)
  return toRoot === '/' ? suffix : `${toRoot}${suffix}`
}

/**
 * Родительская папка пути: `'/photos/2024/a.jpg'` → `'/photos/2024'`,
 * `'/photos'` → `'/'`. Пустой путь и корневой `'/'` дают `'/'`.
 *
 * Логика перенесена из двух копий без изменений — поведение остаётся прежним,
 * меняется только место, где правило живёт.
 */
export const getParentPath = (path: string): string => {
  if (!path || path === '/') return '/'
  const normalized = path.endsWith('/') ? path.slice(0, -1) : path
  const idx = normalized.lastIndexOf('/')
  if (idx <= 0) return '/'
  return normalized.slice(0, idx)
}
