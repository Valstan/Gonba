import type { CollectionBeforeValidateHook } from 'payload'

import { APIError } from 'payload'

import { containsProfanity } from '../profanity'
import { isAllowedMime } from '../s3'
import {
  clampText,
  enforceUgcRateLimit,
  isContentStaff,
  isUgcKind,
  OBJECT_KEY_RE,
  UGC_MAX_AUTHOR,
  UGC_MAX_CAPTION,
  UGC_MAX_FILES,
  UGC_MAX_PHOTO_MB,
  UGC_MAX_VIDEO_MB,
} from '../ugc'
import { readFiniteNumber } from '@/utilities/numbers'

// Анти-спам + валидация + санитайз публичной отправки в «Народную ленту»
// (POST /api/submissions). Контент анонимный (без аккаунтов); постмодерация → этот
// хук лишь отсекает грубый флуд и явный мусор/мат на входе. Персонал (ручной ввод
// в /admin) не ограничиваем.
//
// Серверная перепроверка НЕ доверяет клиент-валидации: objectKey должен иметь наш
// формат (media/lenta/<yyyymm>/<uuid>.<ext> — не чужой путь в бакете), mime
// разрешён для kind, размер в пределах лимита. consent проверяется validate-полем.

const MAX = 15 // отправок
const WINDOW_MS = 15 * 60 * 1000 // за 15 минут на IP

// Валидация одного медиа-дескриптора (обложка ИЛИ элемент массива media): тип, формат
// ключа объекта (анти-подмена чужого пути в бакете), mime для типа, размер в лимите.
// Бросает APIError с понятным сообщением. `where` — для текста ошибки (какой файл).
function validateMediaDescriptor(m: unknown, where: string): void {
  if (!m || typeof m !== 'object') throw new APIError(`Некорректный файл (${where}).`, 400)
  const d = m as Record<string, unknown>
  const kind = d.kind
  // Допустимые виды — из общего списка (`server/ugc/ugc.ts`), а не литералами
  // здесь: набор видов объявлен один раз на проект. Сообщение прежнее.
  if (!isUgcKind(kind)) {
    throw new APIError(`Тип должен быть photo или video (${where}).`, 400)
  }
  if (typeof d.objectKey !== 'string' || !OBJECT_KEY_RE.test(d.objectKey)) {
    throw new APIError(`Некорректный ключ объекта (${where}).`, 400)
  }
  if (
    d.posterKey != null &&
    (typeof d.posterKey !== 'string' || !OBJECT_KEY_RE.test(d.posterKey))
  ) {
    throw new APIError(`Некорректный ключ постера (${where}).`, 400)
  }
  if (typeof d.mime !== 'string' || !isAllowedMime(kind, d.mime)) {
    throw new APIError(`Неподдерживаемый формат файла (${where}).`, 400)
  }
  const maxBytes = (kind === 'photo' ? UGC_MAX_PHOTO_MB : UGC_MAX_VIDEO_MB) * 1024 * 1024
  // Размер — по общему разбору числа (`readFiniteNumber`), а не через
  // `Number(d.bytes)`.
  //
  // **Что было сломано.** `Number(d.bytes)` — это **приведение типа, а не
  // проверка значения**: `Number(true) === 1`, `Number([5]) === 5`. То есть тело
  // `{"kind":"photo","objectKey":"…","mime":"image/jpeg","bytes":true}` проходило
  // гвард «файл не больше лимита» как «файл в 1 байт» — и **настоящее** значение
  // (`true`) уходило в колонку `bytes` (numeric).
  //
  // **Почему это не «край, а 500».** Payload проверяет число как
  // `!Number.isNaN(Number(v))` (`isNumber`), то есть булево проходит и его
  // проверку тоже; а `parseFloat(true)` — `NaN`, а `NaN` не проходит проверку
  // `min` (`NaN < 0` — ложь). Дальше значение уходит в Postgres как есть:
  // **замер 05.12 на живой локальной БД (Postgres 17)** —
  // `INSERT … (numeric) VALUES (true)` → `22P02 «неверный синтаксис для типа
  // numeric: "true"»**. То есть **500 на публичном анонимном маршруте**
  // `POST /api/submissions` — ровно тот же класс, что закрыт в #1229 для
  // `targetId` жалобы.
  //
  // `readFiniteNumber` — общий канон проекта («число или ничего»): булево,
  // массив, объект, `NaN` и `Infinity` дают `null`, а число и числовая строка
  // проходят. Поведение валидного входа прежнее: обычный размер из клиента —
  // число, и `readFiniteNumber` даёт то же самое значение.
  const bytes = readFiniteNumber(d.bytes)
  if (bytes === null || bytes <= 0 || bytes > maxBytes) {
    const mb = kind === 'photo' ? UGC_MAX_PHOTO_MB : UGC_MAX_VIDEO_MB
    throw new APIError(`Файл слишком большой (максимум ${mb} МБ, ${where}).`, 413)
  }
  // Размер — приводим к числу и **кладём обратно**: иначе в колонку ушёл бы
  // исходный мусор (Payload приводит строку сам, но не приводит булево).
  d.bytes = bytes

  // Ширина, высота и длительность — те же числа, тот же вход, тот же класс
  // дефекта: `width: true` доезжал до numeric-колонки как `true` → 22P02 → 500.
  // Раньше эти поля вообще не проверялись (в отличие от `bytes`).
  //
  // Значение может отсутствовать (фото без размеров, видео без длительности) —
  // тогда поле остаётся как есть (Payload сам не запишет `undefined`).
  for (const field of ['width', 'height', 'durationSec'] as const) {
    if (d[field] === undefined || d[field] === null) continue
    const value = readFiniteNumber(d[field])
    if (value === null) {
      throw new APIError(`Некорректное значение поля ${field} (${where}).`, 400)
    }
    d[field] = value
  }
}

export const rateLimitSubmission: CollectionBeforeValidateHook = ({ data, operation, req }) => {
  if (operation !== 'create') return data
  // Пропуск только для персонала (admin|editor). Раньше здесь стояло `if (req.user) return data`,
  // и любая учётка коллекции `users` (роль `user`/`support`/`manager`) отключала и проверку
  // формата objectKey, и mime, и размеров, и rate-limit: аудит 2026-10-18 показал, что через
  // это аутентифицированный мог подсунуть чужой ключ в `media[]` и удалить чужое медиа.
  if (isContentStaff(req.user)) return data
  if (!data || typeof data !== 'object') throw new APIError('Некорректный запрос.', 400)

  // 1) rate-limit по IP — до обращения к БД. Одна публикация = один POST, даже если в
  //    ней много файлов (файлы грузятся прямо в S3 пресайн-PUT'ами, минуя этот хук).
  //    Форма отказа (429 + «через N мин.») — единая для всех UGC-предохранителей,
  //    см. `enforceUgcRateLimit` в `server/ugc/ugc.ts`.
  enforceUgcRateLimit(req.headers, {
    key: 'ugc-submit',
    max: MAX,
    windowMs: WINDOW_MS,
    subject: 'загрузок',
  })

  // 2) обложка (верхнеуровневые поля = файл №1) + доп. файлы (массив media = №2…№N).
  validateMediaDescriptor(data, 'обложка')
  const extra = data.media
  if (extra != null) {
    if (!Array.isArray(extra)) throw new APIError('Некорректный список файлов.', 400)
    if (extra.length > UGC_MAX_FILES - 1) {
      throw new APIError(`Слишком много файлов (максимум ${UGC_MAX_FILES}).`, 400)
    }
    extra.forEach((m, i) => validateMediaDescriptor(m, `файл ${i + 2}`))
  }

  // 3) санитайз текста + стоп-фильтр мата.
  data.authorName = clampText(data.authorName, UGC_MAX_AUTHOR)
  data.caption = clampText(data.caption, UGC_MAX_CAPTION)
  if (
    (data.authorName && containsProfanity(data.authorName)) ||
    (data.caption && containsProfanity(data.caption))
  ) {
    throw new APIError('Текст содержит недопустимые выражения. Поправьте, пожалуйста.', 400)
  }

  return data
}
