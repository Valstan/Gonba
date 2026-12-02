import { getServerSideURL, SITEMAPS, SITEMAP_FILES, SITEMAP_INDEX_FILE } from './siteFacts.cjs'

export { getServerSideURL, SITEMAPS, SITEMAP_FILES, SITEMAP_INDEX_FILE }

/**
 * Слой карт сайта — одно место.
 *
 * **Что было.** Три карты (`pages`, `posts`, `projects`) были копиями друг
 * друга: свой вывод адреса, свой `limit`, свой список параметров выборки, свои
 * теги кэша. Расхождения между копиями стоили реальных дефектов:
 *
 *   - у карты проектов **никто не сбрасывал тег кэша** — она замирала после
 *     первого запроса (см. `collections/Projects/hooks/revalidateProject.ts`);
 *   - у всех трёх стоял `limit: 1000`, который в Payload **не снимается**
 *     флагом `pagination: false` (см. ниже) — то есть записи сверх тысячи
 *     молча выпадали из карты;
 *   - адрес выводился ещё и отдельно в сборочном конфиге — с запасным
 *     вариантом `https://example.com`, то есть с чужим доменом.
 *
 * **Про `limit` и `pagination: false` (важно, это неочевидно).** В Payload
 * флаг `pagination: false` означает «не считать общее число и не разбивать на
 * страницы», но **не** снимает ограничение выборки: `find` считает
 * `limit = args.limit ?? (pagination ? 10 : 0)` — то есть явный `limit`
 * побеждает, и в SQL уходит `LIMIT 1000`. Снимает ограничение только
 * `limit: 0` (или отсутствие `limit` вместе с `pagination: false`). Поэтому
 * `limit: 1000` рядом с `pagination: false` — это тихая потеря: на живом
 * сайте с тысячей опубликованных записей хвост просто не попадал в карту,
 * без единой ошибки в логах. Параметры ниже — **без** `limit`.
 */

/**
 * Канонические параметры выборки для карты сайта.
 *
 * Фабрика, а не константа: `where`/`select` должны оставаться литеральными
 * типами (`true`, а не `boolean`), иначе Payload их не примет.
 */
export const sitemapFindArgs = () =>
  ({
    overrideAccess: false as const,
    draft: false as const,
    depth: 0,
    pagination: false as const,
    where: { _status: { equals: 'published' } },
    select: { slug: true as const, updatedAt: true as const },
  }) satisfies {
    overrideAccess: false
    draft: false
    depth: number
    pagination: false
    where: { _status: { equals: string } }
    select: { slug: true; updatedAt: true }
  }

/** Документ, из которого собирается запись карты. */
export type SitemapDoc = {
  slug?: string | null
  updatedAt?: string | null
}

/** Запись карты: адрес и дата последнего изменения. */
export type SitemapEntry = {
  loc: string
  lastmod: string
}

/**
 * Собирает записи карты из документов.
 *
 * **Чистая функция** — поэтому и проверяется без БД: маршрут отдаёт ей
 * результат `payload.find`, а тест — подставные документы.
 *
 * @param docs   — опубликованные документы коллекции.
 * @param options.baseUrl     — базовый адрес сайта.
 * @param options.pathPrefix  — префикс пути карты (`/posts`, `/projects`; у страниц — пусто).
 * @param options.rootSlug    — слаг, который в карте живёт по корню (у страниц — `home`).
 * @param options.fallbackDate — дата для документа без `updatedAt`.
 */
export const buildSitemapEntries = (
  docs: SitemapDoc[],
  options: {
    baseUrl: string
    pathPrefix?: string
    rootSlug?: string
    fallbackDate: string
  },
): SitemapEntry[] => {
  const { baseUrl, pathPrefix = '', rootSlug, fallbackDate } = options

  // Хвостовой слеш в базовом адресе дал бы «//» в адресе карты — адрес должен
  // быть один и корректный, а не «почти правильный».
  const base = baseUrl.replace(/\/+$/, '')

  return docs
    .filter((doc) => Boolean(doc?.slug))
    .map((doc) => ({
      loc: doc.slug === rootSlug ? `${base}/` : `${base}${pathPrefix}/${doc.slug}`,
      lastmod: doc.updatedAt || fallbackDate,
    }))
}
