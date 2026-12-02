import configPromise from '@payload-config'
import { getPayload } from 'payload'

import { requireAdmin } from '@/server/auth/requireAdmin'
import { hasAnyRole, VK_IMPORT_QUEUE_ROLES } from '@/server/auth/roles'
import { readBoundedInt } from '@/utilities/numbers'

type QueueListResponse = {
  docs: unknown[]
  pagination: {
    totalDocs: number
    totalPages: number
    page: number
    limit: number
    hasNextPage: boolean
    hasPrevPage: boolean
  }
}

export async function GET(request: Request) {
  const payload = await getPayload({ config: configPromise })
  const auth = await requireAdmin(request)

  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }

  // Гейт «только admin» — общий канон `hasAnyRole` (раньше проверка роли была
  // написана здесь инлайном, а в соседних маршрутах очереди — ещё в двух
  // копиях; набор ролей тот же, поведение прежнее).
  if (!hasAnyRole(auth.user, VK_IMPORT_QUEUE_ROLES)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }

  const url = new URL(request.url)
  const rawStatus = url.searchParams.get('status')?.trim()
  const status = rawStatus === 'published' || rawStatus === 'discarded' ? rawStatus : 'queued'

  // Раньше здесь стояло `Math.max(1, Math.min(200, Number(...)))`: на
  // нечисловом значении `Number` даёт `NaN`, `Math.min`/`Math.max` его не гасят,
  // и `NaN` уезжал в Payload (`sanitizedLimit = limit ?? 10`, а `NaN` не nullish
  // → проходит) → в SQL `LIMIT nan` → Postgres: «столбец "nan" не существует»
  // → 500. Для `page` тот же `NaN` разваливал контракт ответа: `JSON.stringify(NaN)`
  // даёт `null`, то есть `pagination.page` и `totalPages` приходили как `null`.
  const limit = readBoundedInt(url.searchParams.get('limit'), { fallback: 100, min: 1, max: 200 })
  const page = readBoundedInt(url.searchParams.get('page'), { fallback: 1, min: 1 })

  const result = await payload.find({
    collection: 'vkImportQueue',
    limit,
    overrideAccess: true,
    where: {
      status: { equals: status },
    },
    sort: '-queuedAt',
    depth: 2,
    page,
  })

  const totalPages = Math.max(1, Math.ceil((result.totalDocs || 0) / limit))

  return Response.json({
    docs: result.docs,
    pagination: {
      totalDocs: result.totalDocs || 0,
      totalPages,
      page,
      limit,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  } as QueueListResponse)
}
