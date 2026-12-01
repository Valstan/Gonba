import configPromise from '@payload-config'
import type { CollectionSlug } from 'payload'
import { getPayload } from 'payload'

import { requireAdmin } from '@/server/auth/requireAdmin'
import { normalizeApiPath } from '@/server/integrations/yandex-disk'
import { folderPrefix, normalizeDiskPath } from '@/utilities/diskPaths'
import { getServerSideURL } from '@/utilities/getURL'
import { readJsonObject } from '@/utilities/requestBody'

type UsageEntry = {
  collection: string
  id: string | number
  title?: string
  slug?: string
  adminUrl: string
  frontendUrl?: string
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

const buildRelationOr = (fieldPaths: string[], mediaIds: Array<number | string>) => {
  return fieldPaths.map((path) => ({
    [path]: { in: mediaIds },
  }))
}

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

export async function POST(request: Request) {
  const auth = await requireAdmin(request)
  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }

  // Битое тело — «край», а не сбой: 400, не 500 (общий `readJsonObject`).
  const raw = await readJsonObject(request)
  if (!raw) {
    return Response.json({ error: 'Некорректное тело запроса' }, { status: 400 })
  }
  const rawPaths = Array.isArray(raw.paths) ? raw.paths : []
  const paths = rawPaths
    .map((path) => normalizeApiPath(typeof path === 'string' ? path : ''))
    .filter(Boolean)
  if (paths.length === 0) {
    return Response.json({ usages: [] })
  }

  const payload = await getPayload({ config: configPromise })
  const orPaths = paths.flatMap((path) => {
    // Путь — в том виде, в котором он лежит в БД: `media.yandexPath` приходит
    // от Диска с ведущим слэшем и без хвостового.
    const root = normalizeDiskPath(path)
    return [
      { yandexPath: { equals: root } },
      // `contains`, а не `like`. У Payload `like` по ТЕКСТОВОМУ полю — это не
      // «начинается с», а «содержит каждое пробельное слово»:
      // `ILIKE '%/Мои%' AND ILIKE '%фото/%'` (см.
      // `@payloadcms/drizzle/dist/queries/parseParams.js`). Для пути с пробелом
      // такой отбор разъезжался — в выборку попадали файлы из других папок, а
      // нужные могли не попасть. `contains` — это одно `ILIKE '%значение%'`
      // целиком, без разбиения по словам.
      { yandexPath: { contains: folderPrefix(root) } },
    ]
  })

  const mediaDocs = await payload.find({
    collection: 'media',
    depth: 0,
    limit: 200,
    where: {
      or: orPaths,
    },
  })

  const mediaIds = mediaDocs.docs.map((doc) => doc.id)
  if (!mediaIds.length) {
    return Response.json({ usages: [] })
  }
  const mediaIdSet = new Set(mediaIds.map((id) => String(id)))

  const baseUrl = getServerSideURL()
  const usages: UsageEntry[] = []
  const collections: Array<{
    slug: CollectionSlug
    titleField: string
    slugField: string
    relationFields: string[]
    richTextFields: string[]
  }> = [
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

  for (const collection of collections) {
    try {
      const relationOr = buildRelationOr(collection.relationFields, mediaIds)
      const richTextOr = buildRichTextOr(collection.richTextFields, mediaIds)
      const whereOr = [...relationOr, ...richTextOr]
      if (!whereOr.length) continue

      const result = await payload.find({
        collection: collection.slug,
        depth: 0,
        limit: 50,
        where: {
          or: whereOr,
        },
        select: {
          [collection.titleField]: true,
          [collection.slugField]: true,
        },
      })

      for (const doc of result.docs) {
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
    } catch {
      // Skip problematic collection query instead of failing entire response.
    }
  }

  try {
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
  } catch {
    // Skip global lookup failures to keep usage API responsive.
  }

  return Response.json({ usages })
}
