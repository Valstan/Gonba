import { requireAdmin } from '@/server/auth/requireAdmin'
import {
  ensureYandexPath,
  getUploadUrl,
  getYandexErrorFromResponse,
  normalizeApiPath,
  YandexDiskError,
} from '@/server/integrations/yandex-disk'
import { readBooleanDefaultTrue } from '@/utilities/booleans'
import { readJsonObject } from '@/utilities/requestBody'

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
  // Разбор флага — общий канон `readBooleanDefaultTrue` («ложь только когда
  // сказано прямо»). Раньше здесь стояла локальная копия `parseOverwrite`:
  // третья реализация одного и того же правила, причём с контрактом,
  // ПРОТИВОПОЛОЖНЫМ канону `readBoolean` (на `'yes'` копия давала `true`,
  // канон — `false`). Набор принимаемых значений и поведение маршрута
  // **не меняются**: клиент админки шлёт `overwrite: '1' | '0'`, и оба правила
  // на этих значениях дают одно и то же.
  const overwrite = readBooleanDefaultTrue(raw.overwrite)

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
