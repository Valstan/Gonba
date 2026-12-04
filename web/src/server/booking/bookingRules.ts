/**
 * Правила заявки — в одном месте.
 *
 * **Что было написано дважды.** Список допустимых `type` жил и в маршруте
 * (`app/api/bookings/route.ts` — литерал `['event', 'service', 'stay', 'tour',
 * 'other']`), и в коллекции (`collections/Bookings/index.ts` — `options` поля
 * `type`). То же самое с `source`: `['phone', 'website', 'other', 'vk',
 * 'telegram']` против `['website', 'phone', 'vk', 'telegram', 'other']`.
 *
 * Это две реализации одного правила, и разойтись они могут **тихо**: новый тип
 * заявки, добавленный в коллекции, маршрут продолжал бы отвергать (400) — и
 * наоборот, новый `source`, добавленный в маршруте, коллекция продолжала бы
 * отвергать уже на записи. Никто бы об этом не узнал: заявка просто не
 * доходила, а поле в админке показывало не тот набор.
 *
 * Теперь список знает одно место, а маршрут и коллекция берут его оттуда.
 *
 * **Порядок значений** взят из маршрута — оттуда, где он был виден наружу
 * (текст ошибки «Поле type должно быть одним из: …»). Следствие: порядок
 * вариантов в выпадающих списках админки стал тем же (набор — прежний).
 *
 * Модуль намеренно без `server-only` и без зависимостей: его тянет и
 * `payload.config.ts` (через коллекцию `bookings`), и маршрут.
 */

/** Допустимые типы заявки. */
export const BOOKING_TYPES = ['event', 'service', 'stay', 'tour', 'other'] as const

/** Допустимые источники заявки. */
export const BOOKING_SOURCES = ['phone', 'website', 'other', 'vk', 'telegram'] as const

export type BookingType = (typeof BOOKING_TYPES)[number]
export type BookingSource = (typeof BOOKING_SOURCES)[number]

/** Тип заявки известен? (иначе это край, а не «заявка какого-то типа») */
export const isBookingType = (value: unknown): value is BookingType =>
  typeof value === 'string' && (BOOKING_TYPES as readonly string[]).includes(value)

/** Источник заявки известен? */
export const isBookingSource = (value: unknown): value is BookingSource =>
  typeof value === 'string' && (BOOKING_SOURCES as readonly string[]).includes(value)

/**
 * Поле заявки → коллекция, на которую поле ссылается.
 *
 * Карта нужна маршруту дважды: чтобы разобрать id по правилу «положительное
 * целое» и чтобы проверить, что запись действительно существует. Две карты
 * разошлись бы так же, как разошлись списки `type`/`source`.
 */
export const BOOKING_RELATIONS = {
  project: 'projects',
  event: 'events',
  service: 'services',
} as const

export type BookingRelationField = keyof typeof BOOKING_RELATIONS
