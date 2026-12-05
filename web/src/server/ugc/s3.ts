import { createHash, randomUUID } from 'node:crypto'

import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

import type { UgcKind } from './ugc'

// Yandex Object Storage (S3-совместимое) для «Народной ленты» (UGC фото/видео).
//
// Принцип (docs/plans/sabantuy-borrowings.md, этап 1; паттерн Sabantuy): медиа НЕ идёт
// через наш слабый бокс. Браузер получает presigned PUT-ссылку и кладёт файл НАПРЯМУЮ
// в бакет; просмотр — публичный URL объекта (бакет public-read), браузер тянет с Яндекса.
// Основную Media/Я.Диск (ADR-0001) НЕ трогаем — UGC живёт отдельным контуром.
//
// Секреты — только в прод-env `/etc/gonba/gonba.env` (ADR-0005). Пока ключи не заданы —
// `isS3Configured()` = false, endpoint отдаёт 503 (degraded): сборка/типы зелёные без секретов.
//
// **Креды читаются ПО ТРЕБОВАНИЮ, а не в `const` на импорте.**
//
// `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` доставляет **комната КАРМАНА**
// (`server/secrets/bootstrap.ts`, оба в allowlist `ACCEPTED_SECRET_KEYS`), а
// vault-recovery наполняет `process.env` в `instrumentation.ts` **уже после того,
// как модули могли захватить значение в константу** — и модуль при этом закеширован,
// то есть перечитывания не будет.
//
// **Что было сломано.** Раньше креды (и бакет, и endpoint) читались в `const` на
// верхнем уровне модуля. Итог в узком окне (загрузка модуля попала в промежуток
// наполнения env): `isS3Configured()` возвращал `false` **навсегда** — до
// перезапуска процесса, — и `/api/ugc/sign-upload` отдавал 503 «Хранилище медиа
// пока не настроено», то есть загрузка в «Народную ленту» умирала с сообщением,
// которое уводит в настройки, а не в тайминг.
//
// Это **тот же класс**, что закрыт в #1265 для ключа VK-шлюза (`SARAFAN_GATEWAY_KEY`),
// и то же правило, что записано в проекте для солей (`server/ugc/ugc.ts`,
// `utilities/getRequestIpHash.ts`) и настроек Яндекс.Диска
// (`server/integrations/yandex-disk-config.ts`).
//
// **Кэш клиента — на ключ из значений кредов.** Клиент кэшируется, и раньше он
// кэшировался **навсегда**: даже если креды поменялись (ротация), клиент продолжал
// работать со старыми. Теперь ключ кэша — сами значения ⇒ смена кредов видна
// **без перезапуска** (приёмка из `docs/followups/tech-debt.md`: «смена кредов
// видна без перезапуска»).
type S3Config = {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  publicBaseUrl: string
}

/** Конфигурация S3 — читается на каждый вызов (см. шапку файла). */
const readConfig = (): S3Config => {
  const endpoint = process.env.S3_ENDPOINT || 'https://storage.yandexcloud.net'
  const region = process.env.S3_REGION || 'ru-central1'
  const bucket = process.env.S3_BUCKET || ''
  const accessKeyId = process.env.S3_ACCESS_KEY_ID || ''
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || ''
  // Базовый URL раздачи. По умолчанию path-style от endpoint+bucket (детерминированно,
  // без виртуального хоста/DNS-нюансов). Можно переопределить (напр. CDN).
  const publicBaseUrl = (
    process.env.S3_PUBLIC_BASE_URL || `${endpoint}/${bucket}`
  ).replace(/\/+$/, '')
  return { endpoint, region, bucket, accessKeyId, secretAccessKey, publicBaseUrl }
}

const PRESIGN_EXPIRES_SEC = 300 // 5 мин — браузер должен залить сразу

/** Заданы ли все обязательные креды S3. Без них endpoint аплоада отдаёт 503. */
export function isS3Configured(): boolean {
  const { bucket, accessKeyId, secretAccessKey } = readConfig()
  return Boolean(bucket && accessKeyId && secretAccessKey)
}

let cached: { key: string; client: S3Client } | null = null
/**
 * Клиент S3 — кэшируется, но **по ключу из значений конфигурации**.
 *
 * Ключ кэша — производный от значений кредов и адреса: сменились креды ⇒
 * клиент пересобирается, иначе он продолжал бы подписывать запросы старыми
 * ключами (ротация ⇒ presign падает по подписи, а оператор видит «не удалось
 * подготовить загрузку» без причины).
 */
function client(config: S3Config): S3Client {
  // Ключ кэша — **хэш** значений конфигурации, а не их склейка: в склейке
  // лежал бы секрет в виде обычной строки (то есть в дампе кучи/в тексте ошибки
  // он был бы виден целиком). Хэш даёт то же самое — «значения те же ⇒ клиент
  // тот же» — и не хранит секрет в открытом виде.
  const key = createHash('sha256')
    .update(
      [
        config.endpoint,
        config.region,
        config.bucket,
        config.accessKeyId,
        config.secretAccessKey,
      ].join('\n'),
    )
    .digest('hex')
  if (cached && cached.key === key) return cached.client
  const created = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true, // path-style: https://endpoint/bucket/key — без виртуального хоста
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  })
  cached = { key, client: created }
  return created
}

/** Публичный URL объекта по ключу (бакет public-read). */
export function publicUrl(objectKey: string): string {
  return `${readConfig().publicBaseUrl}/${objectKey.replace(/^\/+/, '')}`
}

// Раньше здесь стояла функция `publicHost()` — «хост раздачи для next.config
// remotePatterns / CSP». Она была мёртвой: хост в конфиге задан своими
// средствами, а `PUBLIC_BASE_URL` переопределяется через env. Убрана как
// мёртвый код (knip: unused export).

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
}

/** Разрешённый ли MIME для загрузки данного типа. */
export function isAllowedMime(kind: UgcKind, mime: string): boolean {
  if (kind === 'photo') return mime in EXT_BY_MIME && mime.startsWith('image/')
  return mime in EXT_BY_MIME && mime.startsWith('video/')
}

/** Ключ объекта: media/lenta/<yyyymm>/<uuid>.<ext> (у GONBA фаз нет — сегмент фиксирован). */
export function buildObjectKey(args: { kind: UgcKind; mime: string }): string {
  const ext = EXT_BY_MIME[args.mime] || (args.kind === 'photo' ? 'jpg' : 'mp4')
  const now = new Date()
  const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
  return `media/lenta/${yyyymm}/${randomUUID()}.${ext}`
}

/** Presigned PUT-ссылка: браузер заливает файл напрямую в бакет (срок ~5 мин). */
export async function presignUpload(objectKey: string, contentType: string): Promise<string> {
  const config = readConfig()
  const cmd = new PutObjectCommand({
    Bucket: config.bucket,
    Key: objectKey,
    ContentType: contentType,
  })
  return getSignedUrl(client(config), cmd, { expiresIn: PRESIGN_EXPIRES_SEC })
}

/** Удалить объект из бакета (при удалении публикации автором/персоналом). Без ключей —
 *  no-op; ошибку (нет объекта и т.п.) глушим — удаление записи в БД важнее файла. */
export async function deleteObject(objectKey: string): Promise<void> {
  const config = readConfig()
  if (!config.bucket || !config.accessKeyId || !config.secretAccessKey || !objectKey) return
  try {
    await client(config).send(
      new DeleteObjectCommand({ Bucket: config.bucket, Key: objectKey.replace(/^\/+/, '') }),
    )
  } catch {
    /* best-effort: запись уже помечена removed, объект подчистится при ротации */
  }
}
