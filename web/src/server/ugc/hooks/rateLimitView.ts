import type { CollectionBeforeValidateHook, Where } from 'payload'

import { APIError } from 'payload'

import {
  clientIp,
  enforceUgcRateLimit,
  hashIp,
  isContentStaff,
  ownerHashFromHeaders,
  relId,
} from '../ugc'
import { assertVisibleTarget } from './ugcHelpers'

// Просмотр публикации (POST /api/submission-views). Анонимно, дедуп «один просмотр на
// зрителя»: по браузерному токену ownerHash при наличии (точнее при общем NAT),
// иначе по хешу IP. Лимит отсекает грубый флуд — просмотры массовее лайков, потому
// порог выше. Засчитывается при ОТКРЫТИИ медиа (не при прокрутке); повторный POST
// того же зрителя → 409 (клиент игнорирует).
const MAX = 300 // просмотров
const WINDOW_MS = 10 * 60 * 1000 // за 10 минут на IP

export const rateLimitView: CollectionBeforeValidateHook = async ({ data, operation, req }) => {
  if (operation !== 'create') return data
  // Пропуск только для персонала (admin|editor): раньше `if (req.user)` снимал дедуп
  // просмотров для любой учётки коллекции `users` — накрутка (аудит 2026-10-18, F-5).
  if (isContentStaff(req.user)) return data
  if (!data || typeof data !== 'object') throw new APIError('Некорректный запрос.', 400)

  const ip = clientIp(req.headers)
  enforceUgcRateLimit(req.headers, {
    key: 'ugc-view',
    max: MAX,
    windowMs: WINDOW_MS,
    subject: 'действий',
  })

  const submissionId = relId(data.submission)
  if (!submissionId) throw new APIError('Не указана публикация.', 400)

  // Публикация существует и видима (нельзя засчитать просмотр скрытой/удалённой).
  await assertVisibleTarget(req, 'submissions', submissionId)

  // Дедуп: один просмотр на зрителя. Ключ — ownerHash (точнее при общем NAT), иначе ipHash.
  const ownerHash = ownerHashFromHeaders(req.headers)
  const dedup: Where = ownerHash
    ? { ownerHash: { equals: ownerHash } }
    : { ipHash: { equals: hashIp(ip) } }
  const existing = await req.payload.count({
    collection: 'submission-views',
    where: { and: [{ submission: { equals: submissionId } }, dedup] },
    overrideAccess: true,
    req,
  })
  if (existing.totalDocs > 0) throw new APIError('Просмотр уже засчитан.', 409)

  return data
}
