import { requireAdmin } from '@/server/auth/requireAdmin'
import { getDownloadUrl, normalizeApiPath, YandexDiskError } from '@/server/integrations/yandex-disk'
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
    if (error instanceof YandexDiskError) {
      return Response.json({ error: error.message, details: error.body }, { status: error.status })
    }
    return Response.json({ error: (error as Error).message }, { status: 500 })
  }
}
