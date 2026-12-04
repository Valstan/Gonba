import { requireAdmin } from '@/server/auth/requireAdmin'
import {
  getDownloadUrl,
  normalizeApiPath,
  yandexDiskErrorResponse,
} from '@/server/integrations/yandex-disk'
import { readJsonObject } from '@/utilities/requestBody'

export async function POST(request: Request) {
  const auth = await requireAdmin(request)
  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }

  // Битое тело — «край», а не сбой: 400, не 500 (общий `readJsonObject`).
  const raw = await readJsonObject(request)
  if (!raw) {
    return Response.json({ error: 'Некорректное тело запроса' }, { status: 400 })
  }
  const path = typeof raw.path === 'string' ? normalizeApiPath(raw.path) : ''

  if (!path) {
    return Response.json({ error: 'Требуется путь' }, { status: 400 })
  }

  try {
    const data = await getDownloadUrl(path)
    return Response.json({ data })
  } catch (error) {
    // Разбор отказа Диска в JSON — общий (`yandexDiskErrorResponse`).
    return yandexDiskErrorResponse(error)
  }
}
