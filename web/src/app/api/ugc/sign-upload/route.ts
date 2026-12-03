import { NextResponse } from 'next/server'

import {
  buildObjectKey,
  isAllowedMime,
  isS3Configured,
  presignUpload,
  publicUrl,
} from '@/server/ugc/s3'
import { checkUgcRateLimit, UGC_MAX_PHOTO_MB, UGC_MAX_VIDEO_MB } from '@/server/ugc/ugc'
import { readJsonObject } from '@/utilities/requestBody'

// Выдаёт браузеру presigned PUT-ссылку для прямой загрузки фото/видео в Object Storage,
// минуя наш слабый бокс. Сам файл сюда НЕ грузится — только метаданные (тип/размер).
// Ответ: { uploadUrl, objectKey, publicUrl }. Без S3-кредов — 503 (degraded).
//
// AWS SDK + crypto → нужен node-рантайм; POST не кэшируется.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const RL_MAX = 30 // запросов на подпись
const RL_WINDOW_MS = 10 * 60 * 1000 // за 10 минут на IP

export async function POST(req: Request) {
  const rl = checkUgcRateLimit(req.headers, { key: 'ugc-sign', max: RL_MAX, windowMs: RL_WINDOW_MS })
  if (!rl.ok) {
    return NextResponse.json(
      { error: `Слишком много загрузок. Попробуйте через ${rl.minutes} мин.` },
      { status: 429 },
    )
  }

  if (!isS3Configured()) {
    return NextResponse.json(
      { error: 'Хранилище медиа пока не настроено. Загрузка временно недоступна.' },
      { status: 503 },
    )
  }

  // Тело `null` — это валидный JSON, но не объект: `req.json()` вернёт `null`
  // БЕЗ исключения, и обращение к `body.kind` падало бы TypeError → 500.
  // Общий разбор тела: битое/не-объектное тело — край (400), а не сбой.
  const body = await readJsonObject(req)
  if (!body) {
    return NextResponse.json({ error: 'Некорректный запрос.' }, { status: 400 })
  }

  const kind = body.kind === 'photo' || body.kind === 'video' ? body.kind : null
  const contentType = typeof body.contentType === 'string' ? body.contentType : ''
  const sizeBytes = typeof body.sizeBytes === 'number' && body.sizeBytes > 0 ? body.sizeBytes : 0

  if (!kind) return NextResponse.json({ error: 'Тип должен быть photo или video.' }, { status: 400 })
  if (!isAllowedMime(kind, contentType)) {
    return NextResponse.json({ error: 'Неподдерживаемый формат файла.' }, { status: 400 })
  }
  const maxMb = kind === 'photo' ? UGC_MAX_PHOTO_MB : UGC_MAX_VIDEO_MB
  const maxBytes = maxMb * 1024 * 1024
  if (!sizeBytes || sizeBytes > maxBytes) {
    return NextResponse.json({ error: `Файл слишком большой (максимум ${maxMb} МБ).` }, { status: 413 })
  }

  const objectKey = buildObjectKey({ kind, mime: contentType })
  try {
    const uploadUrl = await presignUpload(objectKey, contentType)
    return NextResponse.json(
      { uploadUrl, objectKey, publicUrl: publicUrl(objectKey), maxBytes },
      { status: 200 },
    )
  } catch (error) {
    // Причина обязана попасть в лог. Раньше исключение глоталось целиком: ни
    // строки в логах, ни намёка в ответе — а на сайте это выглядело как
    // «Не получилось загрузить. Проверьте связь и попробуйте ещё раз».
    // Поломка хранилища (ротация кредов, рассинхрон часов — presign валит по
    // подписи, ошибка SDK) неотличима от «плохой интернет у посетителя», а
    // чинить её приходилось вслепую.
    //
    // Клиенту отдаём **тот же** 502 и **тот же** текст — поведение прежнее;
    // меняется только то, что оператор наконец видит причину.
    console.error(
      `[ugc/sign-upload] presign не удался для ${objectKey}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return NextResponse.json({ error: 'Не удалось подготовить загрузку.' }, { status: 502 })
  }
}
