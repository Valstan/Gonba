/**
 * Отказ Payload → ответ маршрута.
 *
 * **Зачем.** Маршруты зовут Local API (`payload.create`, `payload.update`) напрямую,
 * а не через REST-обвязку Payload. REST-обвязка умеет превращать ошибку Payload в
 * ответ: `ValidationError` (400) и `APIError` (тот код, который бросили) уходят
 * клиенту как есть. Локальный вызов — нет: исключение прилетает в маршрут, и если
 * маршрут его не поймал, посетитель получает 500.
 *
 * **Что это значило на практике.** В `/api/bookings` невалидный `email` (Payload
 * бросает `ValidationError`, 400) и сработавший лимит из хука коллекции
 * (`APIError`, 429) доходили до клиента как **500** — то есть правило проекта
 * «край = 400, а не 500» на этом маршруте не выполнялось. При этом сбой
 * хранилища (обычная ошибка без кода 4xx) должен остаться 500 — иначе поломка БД
 * начала бы выглядеть как «клиент прислал ерунду».
 *
 * **Правило здесь одно:** ошибка с кодом 4xx — это отказ (её вид и код
 * сохраняются); всё остальное — наша ошибка, и она уходит наверх как раньше.
 *
 * `instanceof` здесь не используется намеренно: в Next-сборке пакет `payload`
 * может оказаться продублирован (конфиг и маршрут тянут разные экземпляры
 * модуля), и `ValidationError` из одного экземпляра не узнался бы через
 * `instanceof` другого. Код в `error.status` переживает такую границу — тем же
 * приёмом, что и `isNotFoundError` в `findById.ts`.
 */

export type PayloadRefusal = {
  /** Код ответа (из `error.status`): 4xx — это отказ, а не сбой. */
  status: number
  /** Тексты отказа — в той же форме, что отдаёт сам маршрут. */
  errors: string[]
}

const isClientStatus = (status: unknown): status is number =>
  typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500

/**
 * Тексты ошибки Payload.
 *
 * У ошибки валидации Payload в `data.errors` лежит список `{ path, message }` —
 * по нему собираем «поле: причина» (в форме, которую уже использует маршрут:
 * `customerName is required`). У прочих отказов (`APIError` из хука) `data` нет,
 * и берётся сам текст ошибки.
 */
const collectErrors = (error: unknown): string[] => {
  const data = (error as { data?: unknown } | null)?.data
  const raw = (data as { errors?: unknown } | null)?.errors

  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((item) => {
      if (typeof item === 'string') return item
      if (item && typeof item === 'object') {
        const { path, message } = item as { path?: unknown; message?: unknown }
        if (typeof message === 'string' && message) {
          return typeof path === 'string' && path ? `${path}: ${message}` : message
        }
      }
      return String(item)
    })
  }

  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' && message ? [message] : ['Запрос отклонён']
}

/**
 * Отказ из ошибки Payload — или `null`, если это не отказ.
 *
 * `null` означает «наша ошибка»: её надо пробросить наверх (500), а не отдать
 * клиенту как «край».
 */
export function payloadRefusal(error: unknown): PayloadRefusal | null {
  const status = (error as { status?: unknown } | null)?.status
  if (!isClientStatus(status)) return null
  return { status, errors: collectErrors(error) }
}
