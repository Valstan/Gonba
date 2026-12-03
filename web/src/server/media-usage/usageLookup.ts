import type { CollectionSlug, Payload } from 'payload'

import { normalizeApiPath } from '@/server/integrations/yandex-disk'
import { folderPrefix, normalizeDiskPath } from '@/utilities/diskPaths'
import { getServerSideURL } from '@/utilities/getURL'
import type { UsageEntry } from '@/utilities/usageCheck'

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
 * **Чего здесь нет и почему.** Отбор по richtext остаётся на `like` (то есть
 * «совпадает подстрока где-то в JSON»): он даёт **ложные срабатывания**, но не
 * ложных пропусков, а точный отбор требует живого замера формата `jsonb` на
 * Postgres — это решение владельца, а не обслуживание (пункт в
 * `docs/followups/tech-debt.md`).
 */

/**
 * Размер **страницы** выборки, а не потолок списка.
 *
 * Страницы обходятся все (см. `collectAllPages`), поэтому «страница» — это
 * только размер шага запроса.
 */
const MEDIA_PAGE_SIZE = 200
const DOCS_PAGE_SIZE = 50

/** Коллекции, где ищем ссылки на медиа, и где в них лежит. */
export type UsageLookupCollection = {
  slug: CollectionSlug
  titleField: string
  slugField: string
  /** Пути-связи (FK): `hero.media`, `gallery.image` и т.п. */
  relationFields: string[]
  /** Пути richtext/blocks, где медиа лежит внутри JSON. */
  richTextFields: string[]
}

export const USAGE_LOOKUP_COLLECTIONS: UsageLookupCollection[] = [
  {
    slug: 'pages',
    titleField: 'title',
    slugField: 'slug',
    relationFields: [
      'hero.media',
      'meta.image',
      'layout.items.image',
      'layout.items.photo',
      'layout.media',
    ],
    richTextFields: ['layout', 'hero.richText'],
  },
  {
    slug: 'posts',
    titleField: 'title',
    slugField: 'slug',
    relationFields: ['heroImage', 'meta.image'],
    richTextFields: ['content'],
  },
  {
    slug: 'projects',
    titleField: 'title',
    slugField: 'slug',
    relationFields: ['logo', 'heroImage', 'gallery.image'],
    richTextFields: ['description'],
  },
  {
    slug: 'events',
    titleField: 'title',
    slugField: 'slug',
    relationFields: ['heroImage', 'gallery.image'],
    richTextFields: ['content'],
  },
  {
    slug: 'services',
    titleField: 'title',
    slugField: 'slug',
    relationFields: ['heroImage'],
    richTextFields: ['description'],
  },
  {
    slug: 'products',
    titleField: 'title',
    slugField: 'slug',
    relationFields: ['images.image'],
    richTextFields: ['description'],
  },
]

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

const buildRelationOr = (fieldPaths: string[], mediaIds: Array<number | string>) =>
  fieldPaths.map((path) => ({
    [path]: { in: mediaIds },
  }))

const buildRichTextOr = (fieldPaths: string[], mediaIds: Array<number | string>) => {
  const conditions: Record<string, Record<string, string>>[] = []
  for (const fieldPath of fieldPaths) {
    for (const id of mediaIds) {
      conditions.push({
        [fieldPath]: {
          like: `${id}`,
        },
      })
    }
  }
  return conditions
}

const getStringField = (value: unknown) => (typeof value === 'string' ? value : undefined)

const relationValueToId = (value: unknown) => {
  if (typeof value === 'number' || typeof value === 'string') {
    return String(value)
  }
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id?: unknown }).id
    if (typeof id === 'number' || typeof id === 'string') {
      return String(id)
    }
  }
  return null
}

/**
 * Где используются файлы по указанным путям Диска.
 *
 * **Путь может быть файлом или папкой.** Для папки `contains` по префиксу
 * находит всё её содержимое (включая подпапки) — то есть проверяется папка
 * целиком, а не один файл.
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

  const mediaIdSet = new Set(mediaIds.map((id) => String(id)))
  const baseUrl = getServerSideURL()
  const usages: UsageEntry[] = []

  for (const collection of USAGE_LOOKUP_COLLECTIONS) {
    const relationOr = buildRelationOr(collection.relationFields, mediaIds)
    const richTextOr = buildRichTextOr(collection.richTextFields, mediaIds)
    const whereOr = [...relationOr, ...richTextOr]
    if (!whereOr.length) continue

    const docs = await collectAllPages((page) =>
      payload.find({
        collection: collection.slug,
        depth: 0,
        limit: DOCS_PAGE_SIZE,
        page,
        where: {
          or: whereOr,
        },
        select: {
          [collection.titleField]: true,
          [collection.slugField]: true,
        },
      }),
    )

    for (const doc of docs) {
      const record = doc as unknown as Record<string, unknown>
      const title = getStringField(record[collection.titleField])
      const slug = getStringField(record[collection.slugField])
      const frontendPath = collectionToFrontend(collection.slug, slug)
      usages.push({
        collection: collection.slug,
        id: doc.id,
        title,
        slug,
        adminUrl: `${baseUrl}/admin/collections/${collection.slug}/${doc.id}`,
        frontendUrl: frontendPath ? `${baseUrl}${frontendPath}` : undefined,
      })
    }
  }

  const homeCarousel = (await payload.findGlobal({
    slug: 'homeCarousel',
    depth: 0,
  })) as {
    center?: { image?: unknown }
    items?: Array<{ image?: unknown }>
  }

  const globalMediaIds = [
    relationValueToId(homeCarousel?.center?.image),
    ...(Array.isArray(homeCarousel?.items)
      ? homeCarousel.items.map((item) => relationValueToId(item?.image))
      : []),
  ].filter((value): value is string => Boolean(value))

  if (globalMediaIds.some((id) => mediaIdSet.has(id))) {
    usages.push({
      collection: 'homeCarousel',
      id: 'homeCarousel',
      title: 'Меню-карусель',
      adminUrl: `${baseUrl}/admin/globals/homeCarousel`,
      frontendUrl: `${baseUrl}/`,
    })
  }

  return usages
}
