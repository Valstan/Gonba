import { requireAdmin } from '@/server/auth/requireAdmin'
import {
  ensureYandexPath,
  getUploadUrl,
  getYandexErrorFromResponse,
  normalizeApiPath,
  YandexDiskError,
} from '@/server/integrations/yandex-disk'
import { readJsonObject } from '@/utilities/requestBody'

const parseOverwrite = (raw: unknown) => {
  if (raw === false || raw === 0) return false
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  }
  return true
}

export async function handleYadiskUploadPost(request: Request) {
  const auth = await requireAdmin(request)
  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }

  // Разбор тела — через общий `readJsonObject` (битое тело = 400, не 500).
  const raw = await readJsonObject(request)
  if (!raw) {
    return Response.json({ error: 'Некорректное тело запроса' }, { status: 400 })
  }
  const targetPath = typeof raw.path === 'string' ? normalizeApiPath(raw.path) : ''
  const filename = typeof raw.filename === 'string' ? raw.filename : ''
  const overwrite = parseOverwrite(raw.overwrite)

  if (!targetPath || !filename) {
    return Response.json({ error: 'Требуются путь и имя файла' }, { status: 400 })
  }

  const fullPath = targetPath === '/' ? `/${filename}` : `${targetPath}/${filename}`

  try {
    await ensureYandexPath(targetPath)
    const data = await getUploadUrl(fullPath, overwrite)
    return Response.json({ data })
  } catch (error) {
    if (error instanceof YandexDiskError) {
      return Response.json(
        { error: error.message, details: error.body, code: getYandexErrorFromResponse(error) },
        { status: error.status },
      )
    }
    return Response.json({ error: (error as Error).message }, { status: 500 })
  }
}
