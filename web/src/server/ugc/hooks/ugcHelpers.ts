import type { PayloadRequest } from 'payload'

import { APIError } from 'payload'

import { findByIdOrNull } from '@/server/payload/findById'

// Помощники для хуков «Народной ленты»: загрузка цели реакции/коммента/жалобы и
// проверка её существования/видимости. overrideAccess — серверная проверка целостности.

type UgcCollection = 'submissions' | 'submission-comments'

/**
 * Статус документа по id, либо null если не найден.
 *
 * Раньше здесь стоял `catch { return null }` — он ловил ЛЮБУЮ ошибку, и обрыв БД
 * или таймаут пула превращались в «публикации нет» (404). Теперь `null` означает
 * ровно «документа нет», а сбой хранилища пробрасывается наверх: иначе дедуп
 * жалоб и авто-скрытие отвечают «нет такой публикации» на пустом месте.
 */
async function loadStatus(
  req: PayloadRequest,
  collection: UgcCollection,
  id: number,
): Promise<string | null> {
  // req — чтобы запрос шёл в той же транзакции (видел незакоммиченные изменения).
  const doc = await findByIdOrNull<{ status?: string | null }>(req.payload, collection, id, { req })
  return doc?.status ?? null
}

/** Цель должна существовать и быть видимой (status='visible'), иначе APIError. */
export async function assertVisibleTarget(
  req: PayloadRequest,
  collection: UgcCollection,
  id: number,
): Promise<void> {
  const status = await loadStatus(req, collection, id)
  if (status === null) throw new APIError('Публикация не найдена.', 404)
  if (status !== 'visible') throw new APIError('Действие недоступно для этой публикации.', 409)
}
