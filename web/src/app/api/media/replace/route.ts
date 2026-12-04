import { mergeMediaInto } from '@/server/media-usage/repoint'
import { findByIdOrNull } from '@/server/payload/findById'
import { requireRoles } from '@/server/auth/requireRoles'
import { readJsonObject } from '@/utilities/requestBody'
import { readPositiveInt } from '@/utilities/numbers'

/**
 * POST /api/media/replace   body: { from: number, to: number }
 *
 * Replaces media `from` with media `to` everywhere: re-points every reference
 * (FK columns, gallery/block arrays, Lexical rich-text upload nodes) to `to` via
 * the Local API (version-correct), verifies `from` is no longer used, then
 * deletes `from` (and its Yandex.Disk resource). Phase C.2 "replace with another".
 *
 * Safer than force-delete — content keeps a valid image instead of a broken one.
 * If `from` is used in a collection without a repoint field-map (Pages blocks,
 * media caption), the merge aborts before deleting — the response explains why.
 *
 * Destructive → admin / editor only (collection `delete` access; `overrideAccess`
 * is used internally so the gate lives here).
 */
export async function POST(request: Request) {
  // Гейт роли — общий механизм `requireRoles`; набор ролей прежний
  // (admin|editor — как delete-доступ коллекции Media) и не меняется.
  const auth = await requireRoles(request, ['admin', 'editor'])
  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }
  const req = auth.req

  // Общий разбор тела: битое/не-объектное тело — край (400), а не сбой.
  const body = await readJsonObject(request)
  if (!body) {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // id — число или числовая строка (маршрут и раньше принимал «12», и менять
  // этот контракт незачем). Но **не** `true` и **не** `[5]`: `Number(true) === 1`
  // и `Number([5]) === 5`, то есть тело `{"from": true, "to": 2}` заменяло
  // медиафайл **#1** — не тот, который оператор выбрал.
  const fromId = readPositiveInt(body.from)
  const toId = readPositiveInt(body.to)
  if (fromId === null || toId === null) {
    return Response.json({ error: 'Invalid from/to id' }, { status: 400 })
  }
  if (fromId === toId) {
    return Response.json({ error: 'Нельзя заменить медиафайл на самого себя' }, { status: 400 })
  }

  // Target must exist before we repoint anything to it.
  const target = await findByIdOrNull(req.payload, 'media', toId)
  if (!target) {
    return Response.json({ error: `Целевой медиафайл #${toId} не найден` }, { status: 400 })
  }

  try {
    const { repointed } = await mergeMediaInto(req.payload, fromId, toId)
    return Response.json({ ok: true, from: fromId, to: toId, repointed })
  } catch (err) {
    const message = (err as Error).message || 'Не удалось заменить медиафайл'
    req.payload.logger.error(`media/replace from=${fromId} to=${toId} failed: ${message}`)
    // The repoint engine throws human-readable Russian messages (unknown
    // collection / residual usage) — surface them so the admin knows what to do.
    return Response.json({ error: message }, { status: 409 })
  }
}
