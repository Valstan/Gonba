import { requireRoles } from '@/server/auth/requireRoles'
import { readJsonObject } from '@/utilities/requestBody'
import { readPositiveInt } from '@/utilities/numbers'

/**
 * POST /api/media/force-delete   body: { id: number }
 *
 * Deletes a Media file even though it is still referenced somewhere, bypassing
 * the safe-delete guard (Phase C.2). References are NOT repointed — they become
 * broken/NULL. This is the explicit "delete anyway" escape hatch behind a clear
 * warning in the admin UI (`MediaActions`). `afterDelete` cascades to remove the
 * Yandex.Disk resource.
 *
 * Destructive → admin / editor only (same as the collection's `delete` access;
 * `overrideAccess` is used internally so the gate must live here).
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
  // и `Number([5]) === 5`, то есть тело `{"id": true}` удаляло медиафайл **#1**.
  const mediaId = readPositiveInt(body.id)
  if (mediaId === null) {
    return Response.json({ error: 'Invalid id' }, { status: 400 })
  }

  try {
    await req.payload.delete({
      collection: 'media',
      id: mediaId,
      overrideAccess: true,
      context: { forceDelete: true },
    })
    return Response.json({ ok: true, deleted: mediaId })
  } catch (err) {
    req.payload.logger.error(`media/force-delete id=${mediaId} failed: ${(err as Error).message}`)
    return Response.json({ error: 'Не удалось удалить медиафайл' }, { status: 500 })
  }
}
