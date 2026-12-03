import { createHash } from 'node:crypto'

import { APIError } from 'payload'

import { extractClientIp } from '@/utilities/clientIp'
import { readPositiveIntEnv } from '@/utilities/env'
import { hashWithSalt } from '@/utilities/hash'
import { hasAnyRole } from '@/server/auth/roles'
import { rateLimit } from '@/server/rate-limit/fixedWindow'

// Общие константы и утилиты «Народной ленты» (UGC фото/видео). Портировано из Sabantuy
// (docs/plans/sabantuy-borrowings.md, этап 1); фазы фестиваля убраны — GONBA без сезона.
// Разделяемы между коллекциями, хуками и роутами — единый источник правды по лимитам.

export const UGC_KINDS = ['photo', 'video'] as const
export const UGC_STATUSES = ['visible', 'hidden', 'removed'] as const

export type UgcKind = (typeof UGC_KINDS)[number]

/** Вид файла известен? ('photo' | 'video') — иначе цель/файл неизвестны. */
export const isUgcKind = (value: unknown): value is UgcKind =>
  typeof value === 'string' && (UGC_KINDS as readonly string[]).includes(value)

// Порог авто-скрытия по жалобам. Постмодерация: контент виден сразу, но при накоплении
// жалоб система прячет до разбора персоналом.
//
// Числа конфигурации — через канон разбора чисел из env (`utilities/env.ts`).
// Раньше стояло `Number(process.env.X) || D`: `NaN` и `0` отсекались, но
// **отрицательное, дробное и `Infinity` проходили насквозь**, а для этих четырёх
// величин «прошло насквозь» — это инверсия правила:
//   - `UGC_REPORT_HIDE_THRESHOLD = -1` → `totalDocs >= -1` всегда true →
//     **одна** жалоба авто-скрывает цель (порог 3 → 1);
//   - `UGC_MAX_PHOTO_MB`/`UGC_MAX_VIDEO_MB = -1` → `maxBytes` отрицательный →
//     **любой** файл отклоняется (413) — загрузка в ленту мертва;
//   - `UGC_MAX_FILES = -1` → `extra.length > -2` всегда true → **любая**
//     публикация с файлами отклоняется (400).
// Теперь плохое значение → дефолт **и предупреждение в лог**, а не тишина.
export const UGC_REPORT_HIDE_THRESHOLD = readPositiveIntEnv('UGC_REPORT_HIDE_THRESHOLD', 3)

// Лимиты размера (МБ) — те же, что в endpoint sign-upload. Сервер перепроверяет на
// создании записи, не доверяя только клиент-валидации.
export const UGC_MAX_PHOTO_MB = readPositiveIntEnv('UGC_MAX_PHOTO_MB', 12)
export const UGC_MAX_VIDEO_MB = readPositiveIntEnv('UGC_MAX_VIDEO_MB', 100)

// Длина текстовых полей (дублируется в maxLength полей — здесь для хук-санитайза).
export const UGC_MAX_AUTHOR = 64
export const UGC_MAX_CAPTION = 500

// Максимум файлов в одной публикации (пост-в-стиле-ВК: одна подпись — много медиа).
// Обложка (верхнеуровневые поля) + массив media (≤ UGC_MAX_FILES-1) = ≤ UGC_MAX_FILES.
export const UGC_MAX_FILES = readPositiveIntEnv('UGC_MAX_FILES', 20)

// Ключ объекта, который выдаёт buildObjectKey: media/lenta/<yyyymm>/<uuid>.<ext>.
// Проверяем формат при создании записи, чтобы аноним не подсунул произвольный путь
// (напр. ссылку на чужой объект бакета).
export const OBJECT_KEY_RE =
  /^media\/[a-z0-9-]+\/\d{6}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$/

/** IP клиента — с доверенного хопа (первый хоп XFF задаёт сам клиент, см. `extractClientIp`). */
export function clientIp(headers: Headers): string {
  return extractClientIp(headers) || 'unknown'
}

/**
 * Персонал контента: роли, которым можно пропускать анти-абуз UGC-хуков.
 *
 * **Почему отдельная функция.** В этих хуках раньше стояло `if (req.user) return data` —
 * то есть «аутентифицирован» читалось как «персонал». Любая учётка коллекции `users`
 * (включая роль `user`/`support`/`manager`) отключала и валидацию ключей объекта, и
 * rate-limit, и дедуп жалоб: анонимные предохранители обходились бесплатно, а три
 * жалобы подряд авто-скрывали чужую публикацию. Персонал — это ровно те роли, что и в
 * `adminOrEditor` (admin|editor); `manager` — инфраструктурная роль (Я.Диск, VK-импорт),
 * модерация ленты ей не вверена.
 */
export const CONTENT_STAFF_ROLES = ['admin', 'editor'] as const

export function isContentStaff(user: unknown): boolean {
  return hasAnyRole(user, CONTENT_STAFF_ROLES)
}

/**
 * Соль для необратимых хешей UGC.
 *
 * Порядок: свой `<name>` → `PAYLOAD_SECRET` (обязателен для запуска приложения,
 * с одноразовым предупреждением) → ошибка. Публичного литерала-заглушки здесь
 * НЕТ намеренно: раньше стояли `'gonba-ugc'` / `'gonba-ugc-owner'`, и хотя они
 * не срабатывали (PAYLOAD_SECRET задан всегда), это тот же класс, что подорвал
 * `getRequestIpHash` 2026-08-25 — известная соль делает хеш обратимым перебором,
 * не подавая никакого сигнала (#179). Пространство входов здесь перечислимо
 * (IPv4), значит известная соль отменяла бы меру целиком, а не ослабляла.
 *
 * Читается на каждый вызов, а не в `const` на импорте: vault-recovery наполняет
 * `process.env` в `instrumentation.ts` уже после того, как модули были загружены.
 */
const warnedSalts = new Set<string>()

function resolveSalt(name: 'UGC_IP_SALT' | 'UGC_OWNER_SALT'): string {
  const explicit = process.env[name]?.trim()
  if (explicit) return explicit

  const payloadSecret = process.env.PAYLOAD_SECRET
  if (payloadSecret) {
    if (!warnedSalts.has(name)) {
      warnedSalts.add(name)
      console.warn(`[ugc] ${name} не задан — хеширую на PAYLOAD_SECRET. Работает, но соль общая с другими механизмами; задай отдельную.`)
    }
    return payloadSecret
  }

  throw new Error(`[ugc] нет ни ${name}, ни PAYLOAD_SECRET — хешировать нечем; публичной соли по умолчанию здесь нет намеренно.`)
}

// Хеш IP нужен для дедупа лайков/жалоб и трассировки абьюза — храним необратимо
// (sha256, усечён до 128 бит), сам IP в БД не пишем (минимизация ПДн, 152-ФЗ).

/** Необратимый хеш IP (для дедупа реакций/жалоб, не PII). */
export function hashIp(ip: string): string {
  return hashWithSalt(resolveSalt('UGC_IP_SALT'), ip)
}

// --- Владение контентом анонимом («удалить/править своё») ---
// Браузер генерит секрет ownerToken (localStorage) и шлёт его в заголовке X-UGC-Owner
// при создании. Сервер хранит лишь необратимый ownerHash (как ipHash) → по нему хук
// стампит запись, а эндпоинты /api/ugc/* подтверждают «это моё» (хеш токена совпал).
// Не PII: сам токен в БД не пишем, только хеш.

/** Заголовок с браузерным токеном владельца (строчными — Headers.get регистр-независим). */
export const OWNER_TOKEN_HEADER = 'x-ugc-owner'

/** Необратимый хеш токена владельца (привязка контента к браузеру/аккаунту, не PII). */
export function hashOwner(token: string): string {
  return createHash('sha256').update(`owner:${resolveSalt('UGC_OWNER_SALT')}:${token}`).digest('hex').slice(0, 32)
}

/** Токен владельца из заголовка (минимальная валидация: UUID-подобная длина). */
export function ownerTokenFromHeaders(headers: Headers): string | null {
  const raw = headers.get(OWNER_TOKEN_HEADER)
  if (!raw) return null
  const token = raw.trim()
  if (token.length < 16 || token.length > 200) return null
  return token
}

/** ownerHash из запроса (null, если токена нет/он невалиден). */
export function ownerHashFromHeaders(headers: Headers): string | null {
  const token = ownerTokenFromHeaders(headers)
  return token ? hashOwner(token) : null
}

// Цели жалоб (content-reports): на что можно пожаловаться.
export const UGC_REPORT_TARGETS = ['submission', 'comment'] as const
export type UgcReportTarget = (typeof UGC_REPORT_TARGETS)[number]

/**
 * Куда смотрит жалоба: тип цели → коллекция Payload.
 *
 * **Почему это одна карта, а не две проверки руками.** Соответствие «тип жалобы →
 * коллекция» было написано **дважды** — в `hooks/rateLimitReport.ts` и в
 * `hooks/applyContentReport.ts`, — а сам список допустимых целей был продублирован
 * литералом в обоих. Расхождение здесь не косметическое: если в
 * `UGC_REPORT_TARGETS` добавили бы новую цель, `rateLimitReport` её принял бы, а
 * `applyContentReport` — **молча проигнорировал** (там проверка стояла на
 * литералах), то есть авто-скрытие по порогу жалоб перестало бы работать для
 * новой цели. Никто бы об этом не узнал: жалобы принимались, счётчик рос, а
 * публикация не скрывалась.
 */
export const UGC_REPORT_TARGET_COLLECTIONS = {
  submission: 'submissions',
  comment: 'submission-comments',
} as const

/** Коллекция, в которой живёт цель UGC-действия (жалобы, реакции, комментария). */
export type UgcTargetCollection = (typeof UGC_REPORT_TARGET_COLLECTIONS)[UgcReportTarget]

/** Тип цели жалобы известен? (иначе цель неизвестна — край, а не 500) */
export const isUgcReportTarget = (value: unknown): value is UgcReportTarget =>
  typeof value === 'string' && (UGC_REPORT_TARGETS as readonly string[]).includes(value)

// Управляющие символы (кроме \t=09, \n=0A) — вырезаем из пользовательского текста.
// Строка-форма RegExp с \u-escape (не литеральные control-символы в исходнике).
const CONTROL_CHARS = new RegExp('[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]', 'g')

/** Санитайз пользовательского текста: убрать управляющие символы, схлопнуть пробелы/
 *  переводы строк, trim, ограничить длину. Пусто → undefined. */
export function clampText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const cleaned = v
    .replace(CONTROL_CHARS, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return cleaned ? cleaned.slice(0, max) : undefined
}

/** id из значения relationship-поля Payload (число-id или populated-объект). */
export function relId(v: unknown): number | undefined {
  if (typeof v === 'number') return v
  if (v && typeof v === 'object' && 'id' in v) {
    const id = (v as { id: unknown }).id
    return typeof id === 'number' ? id : undefined
  }
  return undefined
}

// --- Лимит частоты UGC по IP: одно место на пять предохранителей ---

/**
 * Решение по лимиту частоты: `ok` + **сколько минут ждать** до сброса окна.
 *
 * Минуты считаются здесь, а не в каждом вызывающем: формула
 * `max(1, ceil(retryAfterMs / 60_000))` стояла в пяти местах одинаково, и
 * разъехаться могла в любом — а вместе с ней разъезжается и текст ошибки.
 */
export type UgcRateLimitDecision = { ok: boolean; minutes: number }

/**
 * Проверка лимита частоты по IP клиента.
 *
 * Ключ корзины — `<key>:<ip>`, то есть ровно тот же, что был в хуках до
 * этого (поведение не меняется: та же корзина, тот же лимит, то же окно).
 */
export function checkUgcRateLimit(
  headers: Headers,
  opts: { key: string; max: number; windowMs: number },
): UgcRateLimitDecision {
  const { ok, retryAfterMs } = rateLimit(
    `${opts.key}:${clientIp(headers)}`,
    opts.max,
    opts.windowMs,
  )
  return { ok, minutes: Math.max(1, Math.ceil(retryAfterMs / 60_000)) }
}

/**
 * То же, но с отказом: бросает `APIError` 429 с сообщением в единой форме
 * «Слишком много <subject>. Попробуйте ещё раз через N мин.».
 *
 * Раньше эта форма была продублирована в пяти хуках коллекций
 * (`rateLimitSubmission` / `rateLimitReport` / `rateLimitView` /
 * `rateLimitComment` / `rateLimitReaction`) — шесть строк одинакового кода в
 * пяти местах, где любая правка одного меняла бы только один из лимитов.
 */
export function enforceUgcRateLimit(
  headers: Headers,
  opts: { key: string; max: number; windowMs: number; subject: string },
): void {
  const decision = checkUgcRateLimit(headers, opts)
  if (!decision.ok) {
    throw new APIError(
      `Слишком много ${opts.subject}. Попробуйте ещё раз через ${decision.minutes} мин.`,
      429,
    )
  }
}
