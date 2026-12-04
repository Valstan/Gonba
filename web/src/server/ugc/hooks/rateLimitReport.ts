import type { CollectionBeforeValidateHook } from 'payload'

import { APIError } from 'payload'

import {
  clampText,
  clientIp,
  enforceUgcRateLimit,
  hashIp,
  isContentStaff,
  isUgcReportTarget,
  UGC_REPORT_TARGET_COLLECTIONS,
} from '../ugc'
import { assertVisibleTarget } from './ugcHelpers'
import { readPositiveInt } from '@/utilities/numbers'

// Жалоба на публикацию/комментарий (POST /api/content-reports). Анонимно. Хук:
// rate-limit + валидация цели (существует и видима) + дедуп (одна жалоба на
// цель+IP) + санитайз причины. afterChange (applyContentReport) считает жалобы и
// авто-скрывает цель на пороге.
const MAX = 20 // жалоб
const WINDOW_MS = 10 * 60 * 1000 // за 10 минут на IP
const MAX_REASON = 500

export const rateLimitReport: CollectionBeforeValidateHook = async ({ data, operation, req }) => {
  if (operation !== 'create') return data
  // Пропуск только для персонала (admin|editor): раньше `if (req.user)` снимал и лимит,
  // и дедуп `(targetType,targetId,ipHash)` — три жалобы подряд под любой учёткой
  // авто-скрывали чужую публикацию (аудит 2026-10-18, F-5).
  if (isContentStaff(req.user)) return data
  if (!data || typeof data !== 'object') throw new APIError('Некорректный запрос.', 400)

  const ip = clientIp(req.headers)
  enforceUgcRateLimit(req.headers, {
    key: 'ugc-report',
    max: MAX,
    windowMs: WINDOW_MS,
    subject: 'жалоб',
  })

  const targetType = data.targetType
  // Тип цели и коллекция — из общего места (`server/ugc/ugc.ts`). Раньше и
  // список целей, и соответствие «тип → коллекция» были написаны здесь
  // литералами, а в `applyContentReport` — **теми же литералами, но другими**:
  // новая цель жалобы принималась бы, а авто-скрытие по ней — нет.
  if (!isUgcReportTarget(targetType)) {
    throw new APIError('Неизвестный тип цели.', 400)
  }
  // id цели — положительное целое, по общему канону разбора входа
  // (`readPositiveInt`: «число или числовая строка — это id, остальное — нет»).
  //
  // **Что было сломано.** Здесь стояло `Number(data.targetId)` — а это **не
  // проверка числа**: `Number(true) === 1`, `Number([5]) === 5`. То есть тело
  // `{"targetType":"submission","targetId":true}` проходило гвард как «жалоба
  // на публикацию #1»: хук проверял видимость **чужой** публикации, а дальше
  // Payload принимал `true` как число (его `isNumber` — это `!Number.isNaN(Number(v))`,
  // а `Number(true)` — 1, не `NaN`) и клал булево в numeric-колонку →
  // Postgres отвечал «неверный синтаксис для типа numeric: "true"» (замер
  // 04.12, `22P02`) → **500 на публичном анонимном маршруте**. А если публикации
  // #1 нет — отказ «Публикация не найдена» (404), то есть мусор на входе
  // выглядел как «нет такой публикации».
  //
  // Теперь мусор отвергается на входе — 400 «Некорректная цель.», как и прежде
  // для нуля, отрицательного и дробного. Числовая строка принимается, как и
  // раньше (Payload такие значения сам приводит к числу).
  const targetId = readPositiveInt(data.targetId)
  if (targetId === null) throw new APIError('Некорректная цель.', 400)

  const collection = UGC_REPORT_TARGET_COLLECTIONS[targetType]
  await assertVisibleTarget(req, collection, targetId)

  // Дедуп: одна жалоба на (targetType, targetId, ipHash).
  const ipHash = hashIp(ip)
  const existing = await req.payload.count({
    collection: 'content-reports',
    where: {
      and: [
        { targetType: { equals: targetType } },
        { targetId: { equals: targetId } },
        { ipHash: { equals: ipHash } },
      ],
    },
    overrideAccess: true,
    req,
  })
  if (existing.totalDocs > 0) throw new APIError('Вы уже пожаловались на это.', 409)

  data.reason = clampText(data.reason, MAX_REASON)

  return data
}
