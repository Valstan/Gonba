import configPromise from '@payload-config'
import { getPayload } from 'payload'

import { requireAdmin } from '@/server/auth/requireAdmin'
import { hasAnyRole, VK_IMPORT_QUEUE_ROLES } from '@/server/auth/roles'
import {
  matchesVkSlugFamily,
  vkPostSlug,
  vkSlugNeedle,
  vkStableSlug,
} from '@/server/integrations/vkSlug'
import { readJsonObject } from '@/utilities/requestBody'
import { readQueueId } from '@/server/vk-import/queueId'

type QueueDoc = {
  id: number
  status: 'queued' | 'published' | 'discarded'
  title?: string
  text?: string
  previewText?: string
  sourceGroupId?: number
  sourcePostId?: number
  sourceUrl?: string
  heroImage?: { id?: number } | number | null
}

const richTextFromText = (text: string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          {
            type: 'text',
            text,
            detail: 0,
            format: 0,
            mode: 'normal',
            style: '',
            version: 1,
          },
        ],
        direction: 'ltr' as const,
        format: '' as const,
        indent: 0,
        version: 1,
      },
    ],
    direction: 'ltr' as const,
    format: '' as const,
    indent: 0,
    version: 1,
  },
})

const getQueueEntry = async (payload: Awaited<ReturnType<typeof getPayload>>, id: number) => {
  const result = await payload.find({
    collection: 'vkImportQueue',
    limit: 1,
    overrideAccess: true,
    where: { id: { equals: id } },
    depth: 2,
  })

  if (!result.docs.length) return null
  return result.docs[0] as unknown as QueueDoc
}

const ensureCategory = async (payload: Awaited<ReturnType<typeof getPayload>>, slug: string) => {
  const existing = await payload.find({
    collection: 'categories',
    limit: 1,
    overrideAccess: true,
    where: { slug: { equals: slug } },
  })

  if (existing.docs.length && existing.docs[0]?.id) {
    return Number(existing.docs[0].id)
  }

  const created = await payload.create({
    collection: 'categories',
    overrideAccess: true,
    data: {
      slug,
      title: slug,
    },
  })

  return Number(created.id)
}

const normalizeSectionSlug = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

const toHeroImageId = (heroImage?: QueueDoc['heroImage']) => {
  if (!heroImage) return undefined
  if (typeof heroImage === 'number') return heroImage
  if (typeof heroImage === 'object' && !Array.isArray(heroImage) && Number.isFinite(Number(heroImage.id))) {
    return Number(heroImage.id)
  }

  return undefined
}

type QueueRouteContext = {
  params: Promise<{ id: string }>
}

export async function POST(request: Request, context: QueueRouteContext) {
  const payload = await getPayload({ config: configPromise })
  const auth = await requireAdmin(request)

  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }

  // Гейт «только admin» — общий канон `hasAnyRole` (набор ролей прежний:
  // локальная копия `ensureAdminOnly` была его дословным близнецом).
  if (!hasAnyRole(auth.user, VK_IMPORT_QUEUE_ROLES)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }

  const { id } = await context.params
  // id записи очереди — положительное целое, по общему правилу очереди
  // (`server/vk-import/queueId.ts` → `readPositiveInt`). Раньше здесь стояло
  // `Number(id)` + `Number.isFinite(...)`, а это **не проверка числа**:
  // `Number.isFinite(1.5)` — истина, поэтому дробный сегмент проходил гвард и
  // доезжал до БД (`where "vk_import_queue"."id" = $1` по колонке `serial`/
  // `integer`) → Postgres отвечал «неверный синтаксис для типа integer: "1.5"»
  // (замер 04.12, `22P02`) → **500 вместо 400**. Текст и код отказа прежние.
  const queueId = readQueueId(id)
  if (queueId === null) {
    return Response.json({ error: 'Invalid queue id' }, { status: 400 })
  }

  // Тело `null` — валидный JSON, но не объект: `request.json()` вернёт `null`
  // БЕЗ исключения, и `body.targetSectionSlug` упал бы TypeError → 500.
  const body = (await readJsonObject(request)) ?? {}
  const targetSectionSlug = normalizeSectionSlug(body.targetSectionSlug)
  if (!targetSectionSlug) {
    return Response.json({ error: 'targetSectionSlug is required' }, { status: 400 })
  }

  const queueEntry = await getQueueEntry(payload, queueId)
  if (!queueEntry) {
    return Response.json({ error: 'Queue entry not found' }, { status: 404 })
  }

  if (queueEntry.status !== 'queued') {
    return Response.json({ error: 'Queue item is not in queued state' }, { status: 409 })
  }

  // Идентичность VK-поста. Без неё нельзя ни построить канонический slug, ни
  // понять, не опубликован ли этот же VK-пост другим путём (автосинком).
  // Поля в коллекции обязательные, но проверка всё равно нужна: молчаливый
  // fallback дал бы slug, по которому пост невозможно потом узнать.
  const sourceGroupId = Number(queueEntry.sourceGroupId)
  const sourcePostId = Number(queueEntry.sourcePostId)
  if (!Number.isFinite(sourceGroupId) || !Number.isFinite(sourcePostId)) {
    return Response.json({ error: 'Queue entry has no VK identity (sourceGroupId/sourcePostId)' }, { status: 400 })
  }

  // **Анти-дубль.** Тот же VK-пост мог быть уже опубликован — автосинком или
  // прошлой ручной публикацией. Раньше проверка сравнивала ТОЧНЫЙ полный slug,
  // а slug'ы двух путей не совпадали (у автосинка `vk-<group>-<post>-…`, здесь
  // было `<group>-<post>-…`), поэтому один и тот же пост получал две записи на
  // сайте. Теперь оба пути пользуются одним семейством ключей, и якорный матч
  // узнаёт оба формата (включая legacy — посты, опубликованные до 02.12).
  const existingCandidates = await payload.find({
    collection: 'posts',
    overrideAccess: true,
    depth: 0,
    pagination: false,
    select: { slug: true },
    where: { slug: { like: vkSlugNeedle(sourceGroupId, sourcePostId) } },
  })
  const existingDoc = existingCandidates.docs.find((d) =>
    matchesVkSlugFamily((d as { slug?: string | null }).slug, sourceGroupId, sourcePostId),
  )
  if (existingDoc) {
    // Пост уже на сайте — второй раз его не создаём. Запись очереди привязываем
    // к существующему посту, чтобы оператор не публиковал её снова.
    const existingPostId = Number((existingDoc as { id?: number }).id)
    await payload.update({
      collection: 'vkImportQueue',
      id: queueEntry.id,
      overrideAccess: true,
      data: {
        status: 'published',
        publishedPostId: existingPostId,
      },
    })
    return Response.json({
      ok: true,
      duplicate: true,
      queueId,
      postId: existingPostId,
      slug: (existingDoc as { slug?: string | null }).slug ?? vkStableSlug(sourceGroupId, sourcePostId),
    })
  }

  const categoryId = await ensureCategory(payload, targetSectionSlug)
  if (!Number.isFinite(categoryId)) {
    return Response.json({ error: 'Failed to resolve section category' }, { status: 500 })
  }

  // Канонический slug — те же правила, что у автосинка (`server/integrations/vkSlug.ts`).
  // Счётчик на конце — на случай, если такой slug занят посторонним постом.
  const baseSlug = vkPostSlug(sourceGroupId, sourcePostId, queueEntry.title || 'vk-post')
  let slug = baseSlug
  let suffix = 1
  while (true) {
    const existing = await payload.find({
      collection: 'posts',
      limit: 1,
      overrideAccess: true,
      where: { slug: { equals: slug } },
    })
    if (!existing.docs.length) break
    suffix += 1
    slug = `${baseSlug}-${suffix}`
  }

  const heroImageId = toHeroImageId(queueEntry.heroImage)
  const text = queueEntry.text || ''
  const post = await payload.create({
    collection: 'posts',
    overrideAccess: true,
    data: {
      title: queueEntry.title || 'Пост VK',
      slug,
      postType: 'news',
      categories: [categoryId],
      content: richTextFromText(text),
      heroImage: heroImageId,
      meta: {
        title: queueEntry.title || 'Пост VK',
        description: queueEntry.previewText || '',
        ...(heroImageId ? { image: heroImageId } : {}),
      },
      _status: 'published',
      publishedAt: new Date().toISOString(),
    },
    context: {
      disableRevalidate: true,
    },
  })

  await payload.update({
    collection: 'vkImportQueue',
    id: queueEntry.id,
    overrideAccess: true,
    data: {
      status: 'published',
      publishedPostId: Number(post.id),
    },
  })

  return Response.json({ ok: true, duplicate: false, queueId, postId: post.id, slug })
}
