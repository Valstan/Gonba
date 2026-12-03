import type { Payload } from 'payload'

import { normalizeApiPath } from '@/server/integrations/yandex-disk'
import { folderPrefix, normalizeDiskPath } from '@/utilities/diskPaths'
import { getServerSideURL } from '@/utilities/getURL'
import type { UsageEntry } from '@/utilities/usageCheck'

import { findMediaUsagesByIds, type MediaUsage } from './findMediaUsage'
import { COLLECTION_META } from './sources'

/**
 * Поиск «где используется файл на Диске» — **выборка без молчаливого
 * обрезания, ошибки не глотаются**.
 *
 * **Что было не так (промт КАРМАНА #926).** Всё это лежало в маршруте
 * `app/yadisk-api/usage/route.ts` и стоило трёх настоящих дефектов:
 *
 *   1. **Сбой хранилища выглядел как «файл не используется».** Два блока
 *      `catch {}` (по коллекциям и по глобалу «Меню-карусель») ловили **любую**
 *      ошибку — обрыв БД, таймаут пула, незакрытую миграцию — и отдавали
 *      `200 { usages: [] }`. То есть сбой хранилища был неотличим от честного
 *      «использований нет». Ровно тот класс, что закрыт в #398 («404 ≠ сбой БД»)
 *      для загрузки документа по id: пустой список из-за сбоя выглядит как
 *      «искать нечего», и админ удаляет файл, который на сайте нужен.
 *   2. **Выборка обрезалась молча.** `limit: 200` (медиа) и `limit: 50`
 *      (документы) без пагинации — то есть файл, который используется, мог
 *      просто не попасть в ответ. Для пути-**папки** это особенно опасно:
 *      `contains` по префиксу находит всю папку, и media #201 уже не попадал в
 *      выборку, а ответ «использований нет» был ложью.
 *   3. **Правило было размазано по маршруту** — его нельзя было переиспользовать
 *      и нельзя было проверить тестом.
 *
 * **Что стало.** Поиск живёт здесь, обход идёт **по страницам** (тот же
 * паттерн, что в `server/endpoints/yadisk/list-actions.ts` и в
 * `listYandexDisk`), а ошибка **пробрасывается** наверх: маршрут превращает
 * её в 500 с записью в лог, и клиент показывает «ошибка проверки», а не
 * «Не используется».
 *
 * **Что было не так ещё (промт КАРМАНА #943).** К #926 этот модуль искал
 * места использования **своей** картой путей (`USAGE_LOOKUP_COLLECTIONS`) через
 * `payload.find` с `where` — и карта эта была **нерабочей**, а места
 * использования не находились **никогда**:
 *
 *   1. **Пути к медиа внутри блоков страницы выразить нельзя.** Payload
 *      резолвит путь в блоках по **первому** подходящему блоку: `layout.items.image`
 *      (блок «Галерея») — работает, а `layout.items.photo` (блок «Отзывы») и
 *      `layout.media` (блок «Медиа») — **не выражаются вовсе**
 *      (`QueryError: The following paths cannot be queried`).
 *   2. **Richtext не отбирается через `where` вообще.** Ссылка на медиа в
 *      richtext лежит в Lexical upload-узле внутри `jsonb` и **не**
 *      регистрируется в `*_rels`-таблицах (это зафиксировано ещё в
 *      `docs/plans/media-library-integrity.md`, C.1). Оператор `like` по
 *      jsonb-колонке в Postgres — это `ilike` по `jsonb`, а такого оператора
 *      нет: запрос падает с ошибкой SQL.
 *   3. **Две карты «где живёт медиа».** `sources.ts` (движок safe-delete) и
 *      `USAGE_LOOKUP_COLLECTIONS` (здесь) отвечали на один вопрос по-разному —
 *      и разошлись: движок знал про блоки страниц, а эта карта — нет.
 *
 * Итог: `/yadisk-api/usage` отдавал **500 на любой запрос с непустым
 * `paths`** (первой падал `pages`), а клиент честно показывал «ошибка
 * проверки». Теперь поиск идёт **движком** `findMediaUsagesByIds` — по той же
 * карте `sources.ts`, что и safe-delete, — и места использования находятся
 * (включая блоки страниц и ссылки в richtext).
 *
 * **Чего здесь нет и почему.** Адрес домашней страницы (`pages` со slug `home`)
 * и здесь, и в `sources.ts` описан по-разному — это решение владельца
 * (пункт в `docs/SESSION_HANDOFF.md`), поэтому **своя** карта адресов здесь
 * осталась: сводить её с другой — значит решить за владельца.
 */

/**
 * Размер **страницы** выборки, а не потолок списка.
 *
 * Страницы обходятся все (см. `collectAllPages`), поэтому «страница» — это
 * только размер шага запроса.
 */
const MEDIA_PAGE_SIZE = 200

/**
 * Обход выборки по страницам — **без молчаливого обрезания**.
 *
 * Раньше страница бралась одна (`limit: 50` / `limit: 200`), и хвост списка
 * просто не попадал в ответ. Теперь страницы обходятся все, а пустая страница
 * завершает обход (страховка от бесконечного цикла, если `totalPages` врёт).
 *
 * **Ошибка выборки НЕ глотается** — она пробрасывается вызывающему. Это и
 * есть главное отличие от прежнего поведения.
 */
export async function collectAllPages<T>(
  fetchPage: (page: number) => Promise<{ docs?: T[] | null; totalPages?: number | null }>,
): Promise<T[]> {
  const collected: T[] = []
  let page = 1

  for (;;) {
    const result = await fetchPage(page)
    const docs = result?.docs ?? []
    collected.push(...docs)
    if (docs.length === 0) break

    const totalPages = Number(result?.totalPages ?? 0)
    if (!Number.isFinite(totalPages) || totalPages <= page) break
    page += 1
  }

  return collected
}

/**
 * Адрес документа на сайте — **своя карта**, а не `COLLECTION_META` движка.
 *
 * Разница ровно в одном: домашняя страница (`pages` со slug `home`) живёт по
 * `/`, а не по `/home`. Свести это с другим описанием — решение владельца
 * (пункт в `docs/SESSION_HANDOFF.md`), поэтому здесь карта своя.
 */
const collectionToFrontend = (collection: string, slug?: string | null) => {
  if (!slug) return null
  switch (collection) {
    case 'pages':
      return slug === 'home' ? '/' : `/${slug}`
    case 'posts':
      return `/posts/${slug}`
    case 'projects':
      return `/projects/${slug}`
    case 'events':
      return `/events/${slug}`
    case 'services':
      return `/services/${slug}`
    case 'products':
      return `/shop/${slug}`
    default:
      return null
  }
}

/**
 * Имя глобала — **как оно названо в админке** (`HomeCarousel/config.ts`).
 *
 * В движке у глобала своя подпись («Карусель (глобал)») — она для сообщения
 * safe-delete. Здесь админ видит ссылку на глобал, и называть его надо так же,
 * как он назван в самой админке.
 */
const GLOBAL_TITLES: Record<string, string> = {
  home_carousel: 'Меню-карусель',
}

/**
 * Собрать ответ маршрута из мест использования, найденных движком.
 *
 * **Контракт ответа прежний** (`{ usages: UsageEntry[] }`): коллекция, id,
 * заголовок, slug, ссылка в админку и ссылка на сайт. Ссылки — **абсолютные**,
 * как и раньше: клиент открывает их в новой вкладке.
 */
export const toUsageEntries = (usages: MediaUsage[], baseUrl: string): UsageEntry[] =>
  usages.map((usage) => {
    if (usage.isGlobal) {
      // Ключ глобала в Payload (`homeCarousel`), а не ключ карты (`home_carousel`).
      const key = COLLECTION_META[usage.collection]?.key ?? usage.collection
      return {
        collection: key,
        id: key,
        title: GLOBAL_TITLES[usage.collection] ?? usage.title ?? undefined,
        adminUrl: `${baseUrl}${usage.adminUrl}`,
        frontendUrl: `${baseUrl}/`,
      }
    }

    const frontendPath = collectionToFrontend(usage.collection, usage.slug)
    return {
      collection: usage.collection,
      id: usage.docId ?? usage.collection,
      title: usage.title ?? undefined,
      slug: usage.slug ?? undefined,
      adminUrl: `${baseUrl}${usage.adminUrl}`,
      frontendUrl: frontendPath ? `${baseUrl}${frontendPath}` : undefined,
    }
  })

/**
 * Где используются файлы по указанным путям Диска.
 *
 * **Путь может быть файлом или папкой.** Для папки `contains` по префиксу
 * находит всё её содержимое (включая подпапки) — то есть проверяется папка
 * целиком, а не один файл.
 *
 * Путь → медиа (`payload.find` по `yandexPath`, обход по страницам) → места
 * использования (**движок** `findMediaUsagesByIds`, одна карта `sources.ts`).
 *
 * Ошибки **не глотаются**: обрыв БД обязан дойти до маршрута и стать 500, а
 * не «использований нет».
 */
export async function findUsagesForPaths(
  payload: Payload,
  rawPaths: string[],
): Promise<UsageEntry[]> {
  const paths = rawPaths
    .map((path) => normalizeApiPath(typeof path === 'string' ? path : ''))
    .filter(Boolean)
  if (paths.length === 0) return []

  const orPaths = paths.flatMap((path) => {
    // Путь — в том виде, в котором он лежит в БД: `media.yandexPath` приходит
    // от Диска с ведущим слэшем и без хвостового.
    const root = normalizeDiskPath(path)
    return [
      { yandexPath: { equals: root } },
      // `contains`, а не `like`: у Payload `like` по ТЕКСТОВОМУ полю — это
      // «содержит каждое пробельное слово», и для пути с пробелом отбор
      // разъезжался (см. `server/endpoints/yadisk/list-actions.ts`).
      { yandexPath: { contains: folderPrefix(root) } },
    ]
  })

  const mediaDocs = await collectAllPages((page) =>
    payload.find({
      collection: 'media',
      depth: 0,
      limit: MEDIA_PAGE_SIZE,
      page,
      where: {
        or: orPaths,
      },
    }),
  )

  const mediaIds = mediaDocs.map((doc) => doc.id)
  if (!mediaIds.length) return []

  const { usages } = await findMediaUsagesByIds(payload, mediaIds)

  return toUsageEntries(usages, getServerSideURL())
}
