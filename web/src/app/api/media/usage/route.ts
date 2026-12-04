import { findMediaUsage } from '@/server/media-usage/findMediaUsage'
import { requireRoles } from '@/server/auth/requireRoles'
import { readPositiveInt } from '@/utilities/numbers'

/**
 * GET /api/media/usage?id=<mediaId>
 *
 * Returns every document/global that references the given Media file (FK
 * columns, gallery/block arrays, and Lexical upload nodes in rich-text).
 * Backs safe-delete and duplicate-merge — see media-library-integrity.md.
 *
 * Read-only. Admin / editor / manager only (same roles that can manage media).
 */
export async function GET(request: Request) {
  // Гейт роли — общий механизм `requireRoles`; набор ролей прежний
  // (admin|editor|manager) и не меняется.
  const auth = await requireRoles(request, ['admin', 'editor', 'manager'])
  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }
  const req = auth.req

  // id из query-строки — строка; общий разбор принимает и «12», и 12.
  const mediaId = readPositiveInt(new URL(request.url).searchParams.get('id'))
  if (mediaId === null) {
    return Response.json({ error: 'Invalid or missing id' }, { status: 400 })
  }

  try {
    const result = await findMediaUsage(req.payload, mediaId)
    return Response.json(result)
  } catch (err) {
    req.payload.logger.error(`media/usage?id=${mediaId} failed: ${(err as Error).message}`)
    return Response.json({ error: 'Usage lookup failed' }, { status: 500 })
  }
}
