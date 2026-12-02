import type { CollectionBeforeValidateHook } from 'payload'

import { APIError } from 'payload'

import { containsProfanity } from '../profanity'
import {
  clampText,
  enforceUgcRateLimit,
  isContentStaff,
  relId,
  UGC_MAX_AUTHOR,
} from '../ugc'
import { assertVisibleTarget } from './ugcHelpers'

// Комментарий к публикации (POST /api/submission-comments). Анонимно, постмодерация
// (виден сразу). Хук: rate-limit + публикация видима + санитайз + стоп-фильтр мата.
// ipHash/userAgent ставит stampSubmissionMeta (beforeChange).
const MAX = 10 // комментариев
const WINDOW_MS = 10 * 60 * 1000 // за 10 минут на IP
const MAX_BODY = 1000

export const rateLimitComment: CollectionBeforeValidateHook = async ({ data, operation, req }) => {
  if (operation !== 'create') return data
  // Пропуск только для персонала (admin|editor): раньше `if (req.user)` снимал лимиты
  // и дедуп для любой учётки коллекции `users` — аудит 2026-10-18 (F-5).
  if (isContentStaff(req.user)) return data
  if (!data || typeof data !== 'object') throw new APIError('Некорректный запрос.', 400)

  enforceUgcRateLimit(req.headers, {
    key: 'ugc-comment',
    max: MAX,
    windowMs: WINDOW_MS,
    subject: 'комментариев',
  })

  const submissionId = relId(data.submission)
  if (!submissionId) throw new APIError('Не указана публикация.', 400)
  await assertVisibleTarget(req, 'submissions', submissionId)

  data.authorName = clampText(data.authorName, UGC_MAX_AUTHOR)
  data.body = clampText(data.body, MAX_BODY)
  if (!data.body) throw new APIError('Комментарий пуст.', 400)
  if (containsProfanity(data.body) || (data.authorName && containsProfanity(data.authorName))) {
    throw new APIError('Текст содержит недопустимые выражения. Поправьте, пожалуйста.', 400)
  }

  return data
}
