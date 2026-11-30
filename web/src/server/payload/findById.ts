import type { Payload, PayloadRequest } from 'payload'

/**
 * Загрузка документа по id через Local API — с честным разделением «не найдено» и «сбой».
 *
 * **Что было.** Пять мест повторяли одну и ту же защиту:
 *
 * ```ts
 * try {
 *   doc = await payload.findByID({ collection, id, depth: 0, overrideAccess: true })
 * } catch {
 *   return Response.json({ error: 'Не найдено' }, { status: 404 })
 * }
 * ```
 *
 * `catch` без разбора ловит **любую** ошибку — обрыв БД, таймаут пула, незакрытую
 * миграцию, отказ внешнего сервиса — и отдаёт «документ не найдено». Это ровно тот
 * класс, что канон называет «исключение, которое глотает ошибку молча»: сбой
 * хранилища выглядит как отсутствие записи, и клиент (и дежурный) ищут не ту
 * причину. На живых данных это особенно коварно — дедуп жалоб, «своё/не своё» и
 * авто-скрытие начинают отвечать «нет такой публикации» на пустом месте.
 *
 * **Что стало.** Payload различает случаи сам: отсутствующий документ → `NotFound`
 * (`status === 404`), всё остальное — ошибка нашей стороны. Здесь `null`
 * возвращается **только** когда документа действительно нет; любая другая ошибка
 * **пробрасывается** наверх (500), а не выдаётся за «не найдено».
 *
 * Публичные контракты вызывающих не меняются: там, где раньше был 404 на
 * отсутствующем документе, остаётся 404 — с тем же текстом и тем же кодом.
 */

/**
 * «Документа нет» — по статусу, а не по `instanceof NotFound`.
 *
 * `instanceof` здесь ненадёжен: в Next-сборке пакет `payload` может оказаться
 * продублирован (конфиг и маршрут тянут разные экземпляры модуля), и `NotFound`
 * из одного экземпляра не узнается через `instanceof` другого — «не найдено»
 * снова превратилось бы в 500. Статус — единственное, что переживает такую границу.
 */
export function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { status?: unknown }).status === 404
  )
}

export type FindByIdOptions = {
  /** Глубина populate. По умолчанию 0 — как во всех прежних вызовах. */
  depth?: number
  /** Обойти access-контроль (серверная служебная операция). По умолчанию true. */
  overrideAccess?: boolean
  /** Текущий запрос Payload — чтобы чтение шло в той же транзакции. */
  req?: PayloadRequest
  /** Контекст операции (например, `skipYandexCheck` для Я.Диска). */
  context?: Record<string, unknown>
}

/**
 * Документ по id — или `null`, если его нет.
 *
 * `null` = «документа нет» (вызывающий отдаёт 404). Любая другая ошибка
 * пробрасывается: сбой хранилища не должен выглядеть как пустая выборка.
 */
export async function findByIdOrNull<T = Record<string, unknown>>(
  payload: Payload,
  collection: string,
  id: number | string,
  options: FindByIdOptions = {},
): Promise<T | null> {
  const { depth = 0, overrideAccess = true, req, context } = options

  try {
    const doc = await payload.findByID({
      collection: collection as never,
      id,
      depth,
      overrideAccess,
      ...(req ? { req } : {}),
      ...(context ? { context } : {}),
    })
    return (doc ?? null) as T | null
  } catch (error) {
    if (isNotFoundError(error)) return null
    throw error
  }
}
