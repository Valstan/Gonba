import configPromise from '@payload-config'
import { getPayload } from 'payload'

import { requireAdmin } from '@/server/auth/requireAdmin'
import { findUsagesForPaths } from '@/server/media-usage/usageLookup'
import { readJsonObject } from '@/utilities/requestBody'

/**
 * POST /yadisk-api/usage   body: { paths: string[] }
 *
 * Где используются файлы с Яндекс.Диска: список документов и глобалов, в
 * которых на них ссылаются.
 *
 * **Ошибка хранилища — это ошибка, а не «использований нет» (промт КАРМАНА
 * #926).** Раньше здесь стояли два `catch {}`: обрыв БД, таймаут пула или
 * незакрытая миграция отдавались как `200 { usages: [] }`, и админ в
 * «Менеджере Яндекс.Диска» видел «Не используется» — то есть получал отказ
 * там, где правды не было, и мог удалить файл, который на сайте нужен.
 * Теперь поиск живёт в `server/media-usage/usageLookup.ts` (он же обходит
 * выборку **по страницам**, без молчаливого `limit`), а сбой приходит сюда
 * ошибкой: лог + 500. Клиент показывает «ошибка проверки» — и это уже не
 * спутать с отсутствием использований.
 *
 * **Места использования ищет движок (промт КАРМАНА #943).** Раньше модуль
 * искал их **своей** картой путей через `payload.find` с `where` — и не находил
 * **никогда**: пути к медиа внутри блоков страницы через `where` не
 * выражаются, а richtext-отбор падал на SQL. Теперь места использования
 * приходят из `server/media-usage/findMediaUsage.ts` — по той же карте
 * `sources.ts`, что и safe-delete, — поэтому «страница», «блок страницы» и
 * «ссылка в тексте» находятся, а карта «где живёт медиа» у репозитория одна.
 */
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

  const rawPaths = Array.isArray(raw.paths) ? raw.paths : []
  const paths = rawPaths.filter((path): path is string => typeof path === 'string')
  if (paths.length === 0) {
    return Response.json({ usages: [] })
  }

  const payload = await getPayload({ config: configPromise })

  try {
    const usages = await findUsagesForPaths(payload, paths)
    return Response.json({ usages })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    payload.logger.error({ err: error, paths }, `yadisk usage lookup failed: ${message}`)
    return Response.json(
      { error: 'Не удалось проверить использование файлов' },
      { status: 500 },
    )
  }
}
