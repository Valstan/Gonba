import type { CollectionBeforeValidateHook } from 'payload'

import { APIError } from 'payload'

import {
  clientIp,
  enforceUgcRateLimit,
  hashIp,
  isContentStaff,
  relId,
} from '../ugc'
import { assertVisibleTarget } from './ugcHelpers'

// Лайк публикации (POST /api/submission-reactions). Анонимно, дедуп «один лайк на
// браузер/IP» через хеш IP. Лимит отсекает грубый флуд; основной дедуп — проверка
// существующей реакции (submission, ipHash) → 409.
const MAX = 60 // лайков
const WINDOW_MS = 10 * 60 * 1000 // за 10 минут на IP

export const rateLimitReaction: CollectionBeforeValidateHook = async ({ data, operation, req }) => {
  if (operation !== 'create') return data
  // Пропуск только для персонала (admin|editor): раньше `if (req.user)` снимал дедуп
  // для любой учётки коллекции `users` — накрутка счётчиков (аудит 2026-10-18, F-5).
  if (isContentStaff(req.user)) return data
  if (!data || typeof data !== 'object') throw new APIError('Некорректный запрос.', 400)

  const ip = clientIp(req.headers)
  enforceUgcRateLimit(req.headers, {
    key: 'ugc-react',
    max: MAX,
    windowMs: WINDOW_MS,
    subject: 'действий',
  })

  const submissionId = relId(data.submission)
  if (!submissionId) throw new APIError('Не указана публикация.', 400)

  // Публикация существует и видима (нельзя лайкать скрытую/удалённую).
  await assertVisibleTarget(req, 'submissions', submissionId)

  // Дедуп: одна реакция на (submission, ipHash).
  const ipHash = hashIp(ip)
  const existing = await req.payload.count({
    collection: 'submission-reactions',
    where: { and: [{ submission: { equals: submissionId } }, { ipHash: { equals: ipHash } }] },
    overrideAccess: true,
    req,
  })
  if (existing.totalDocs > 0) throw new APIError('Вы уже оценили эту публикацию.', 409)

  return data
}
