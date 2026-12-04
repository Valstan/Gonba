import type { CollectionAfterChangeHook } from 'payload'

import { isUgcReportTarget, UGC_REPORT_HIDE_THRESHOLD, UGC_REPORT_TARGET_COLLECTIONS } from '../ugc'
import { readPositiveInt } from '@/utilities/numbers'

// По факту новой жалобы: пересчитать число жалоб на цель и при достижении порога
// авто-скрыть её (status='hidden' + hiddenReason) до разбора персоналом. Пересчёт
// COUNT'ом (источник правды — таблица жалоб), не ±1. overrideAccess — серверная
// операция в обход field-access.
export const applyContentReport: CollectionAfterChangeHook = async ({ doc, operation, req }) => {
  if (operation !== 'create') return doc

  const targetType = doc?.targetType
  // id цели — тем же правилом, что в `rateLimitReport` (`readPositiveInt`).
  // Раньше здесь стояла **вторая копия** разбора id (`Number(...)` +
  // `Number.isInteger`): правило «это id» было написано дважды в двух местах,
  // и разъехаться могло в любом. Поведение прежнее: `doc.targetId` приходит из
  // БД числом, поэтому валидный id проходит, а не-id (например, дробный, если
  // он всё же попал в базу) — тихо пропускается, как и раньше.
  const targetId = readPositiveInt(doc?.targetId)
  // Тип цели и коллекция — из общего места (`server/ugc/ugc.ts`), как и в
  // `rateLimitReport`. Раньше здесь стояли **те же литералы, что и там, но
  // написанные отдельно**: новая цель жалобы принималась бы хуком, а
  // авто-скрытие по порогу жалоб для неё — молча не работало бы.
  if (!isUgcReportTarget(targetType) || targetId === null) {
    return doc
  }
  const collection = UGC_REPORT_TARGET_COLLECTIONS[targetType]

  try {
    // req во всех вызовах — иначе count/findByID/update идут вне текущей транзакции и
    // не видят только что вставленную жалобу (счётчик отставал бы на 1).
    const { totalDocs } = await req.payload.count({
      collection: 'content-reports',
      where: {
        and: [{ targetType: { equals: targetType } }, { targetId: { equals: targetId } }],
      },
      overrideAccess: true,
      req,
    })

    const target = await req.payload.findByID({
      collection,
      id: targetId,
      depth: 0,
      overrideAccess: true,
      req,
    })

    const data: Record<string, unknown> = { reportCount: totalDocs }
    // Авто-скрытие на пороге — только из видимого (не трогаем уже скрытое/удалённое
    // и ручные решения персонала).
    if (totalDocs >= UGC_REPORT_HIDE_THRESHOLD && target?.status === 'visible') {
      data.status = 'hidden'
      data.hiddenReason = 'авто: жалобы посетителей'
    }

    await req.payload.update({ collection, id: targetId, data, overrideAccess: true, req })
  } catch (err) {
    req.payload.logger.error({ err, targetType, targetId }, 'applyContentReport failed')
  }

  return doc
}
