import configPromise from '@payload-config'
import { getPayload } from 'payload'

import { requireAdmin } from '@/server/auth/requireAdmin'
import { hasAnyRole, VK_IMPORT_QUEUE_ROLES } from '@/server/auth/roles'
import { readQueueId } from '@/server/vk-import/queueId'

type QueueDoc = {
  id: number
  status: 'queued' | 'published' | 'discarded'
}

const getQueueEntry = async (payload: Awaited<ReturnType<typeof getPayload>>, id: number) => {
  const result = await payload.find({
    collection: 'vkImportQueue',
    limit: 1,
    overrideAccess: true,
    where: { id: { equals: id } },
  })
  if (!result.docs.length) return null
  return result.docs[0] as unknown as QueueDoc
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
  // (`server/vk-import/queueId.ts` → `readPositiveInt`). Правило — то же, что в
  // `/publish`: раньше здесь стояла его копия (`Number(id)` +
  // `Number.isFinite(...)`), а это **не проверка числа** — `Number.isFinite(1.5)`
  // истина, поэтому дробный сегмент проходил гвард и доезжал до БД
  // (`where "vk_import_queue"."id" = $1` по колонке `serial`/`integer`) →
  // Postgres отвечал «неверный синтаксис для типа integer: "1.5"» (замер
  // 04.12, `22P02`) → **500 вместо 400**. Текст и код отказа прежние.
  const queueId = readQueueId(id)
  if (queueId === null) {
    return Response.json({ error: 'Invalid queue id' }, { status: 400 })
  }

  const queueEntry = await getQueueEntry(payload, queueId)
  if (!queueEntry) {
    return Response.json({ error: 'Queue entry not found' }, { status: 404 })
  }

  if (queueEntry.status === 'discarded') {
    return Response.json({ ok: true, queueId, alreadyDiscarded: true })
  }

  await payload.update({
    collection: 'vkImportQueue',
    id: queueEntry.id,
    overrideAccess: true,
    data: {
      status: 'discarded',
      publishedPostId: null,
    },
  })

  return Response.json({ ok: true, queueId })
}
