import configPromise from '@payload-config'
import { getPayload } from 'payload'

import type { Booking } from '@/payload-types'
import {
  BOOKING_RELATIONS,
  BOOKING_TYPES,
  isBookingSource,
  isBookingType,
  type BookingRelationField,
} from '@/server/booking/bookingRules'
import { validateBookingInput } from '@/server/booking/validateBooking'
import { sendBookingNotification } from '@/server/notifications/sendBookingNotification'
import { findByIdOrNull } from '@/server/payload/findById'
import { payloadRefusal } from '@/server/payload/payloadRefusal'
import { rateLimit } from '@/server/rate-limit/fixedWindow'
import { clientIp } from '@/server/ugc/ugc'
import { readFiniteNumber, readPositiveInt } from '@/utilities/numbers'
import { readJsonObject } from '@/utilities/requestBody'

/**
 * «Значение есть» — поле прислано и не пустое.
 *
 * Различать надо два разных случая, и раньше их не различали:
 *   - значения нет (поле не прислано или прислано пустым) — заявка просто без
 *     проекта/услуги, это норма;
 *   - значение есть, но это не то, чем оно должно быть (не id, не число) —
 *     ошибка клиента, край (400).
 */
const hasValue = (value: unknown): boolean =>
  value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '')

export async function POST(request: Request) {
  // Анти-абьюз публичной записи (F5 из аудита write-authz): 20 заявок / 10 мин / IP.
  const rl = rateLimit(`bookings:${clientIp(request.headers)}`, 20, 10 * 60 * 1000)
  if (!rl.ok) {
    return Response.json(
      { errors: ['Слишком много заявок. Попробуйте позже.'] },
      { status: 429, headers: { 'Retry-After': String(Math.ceil(rl.retryAfterMs / 1000)) } },
    )
  }

  const payload = await getPayload({ config: configPromise })

  // Тело клиент контролирует целиком, и оно приходит битым чаще, чем кажется.
  // Раньше разбор стоял вне try/catch → битое тело роняло маршрут в 500; остальные
  // маршруты (/api/ugc/*, /api/media/*) отдавали 400. Теперь — тот же 400.
  const body = await readJsonObject(request)
  if (!body) {
    return Response.json({ errors: ['Некорректное тело запроса'] }, { status: 400 })
  }

  // --- id связей: положительное целое («число или числовая строка») ---
  //
  // Канон проекта: id разбирается общей функцией `readPositiveInt`
  // (`utilities/numbers.ts`). Раньше здесь стоял `readFiniteNumber` («любое
  // конечное число»), и значения `0`, `-3`, `1.5` доезжали до БД как
  // relationship-id: Payload проверяет формат id (`isValidID`), но не
  // существование записи, а дальше срабатывал внешний ключ — то есть клиентский
  // мусор превращался в 500 там, где по канону должен быть 400.
  //
  // И второе: «значение есть, но это не id» раньше **молча выбрасывалось** —
  // заявка создавалась без связи (а для товара — без строки «Товар #N»), то есть
  // оператор получал заявку «просто так» и не узнавал, что клиент прислал мусор.
  const relationIds: Partial<Record<BookingRelationField, number>> = {}
  for (const field of Object.keys(BOOKING_RELATIONS) as BookingRelationField[]) {
    const raw = body[field]
    if (!hasValue(raw)) continue
    const id = readPositiveInt(raw)
    if (id === null) {
      return Response.json(
        { errors: [`Поле ${field} должно быть id (положительное целое число)`] },
        { status: 400 },
      )
    }
    relationIds[field] = id
  }

  // Товар — тоже id: битый id больше не теряется молча, а заявка не создаётся
  // вообще (иначе строка «Товар #N» просто исчезала бы из заметок).
  let productId: number | undefined
  if (hasValue(body.productId)) {
    const id = readPositiveInt(body.productId)
    if (id === null) {
      return Response.json(
        { errors: ['Поле productId должно быть id (положительное целое число)'] },
        { status: 400 },
      )
    }
    productId = id
  }

  // Гости — число; что оно целое и неотрицательное, проверяет общий валидатор
  // заявки (`server/booking/validateBooking.ts`).
  let guests: number | undefined
  if (hasValue(body.guests)) {
    const parsed = readFiniteNumber(body.guests)
    if (parsed === null) {
      return Response.json({ errors: ['Поле guests должно быть числом'] }, { status: 400 })
    }
    guests = parsed
  }

  const productPrefix = productId ? `Товар #${productId}\n` : ''
  const userNotes = typeof body.notes === 'string' ? body.notes : ''

  const bookingInput = {
    customerName: body.customerName as string | undefined,
    phone: body.phone as string | undefined,
    email: body.email as string | undefined,
    type: body.type as string | undefined,
    project: relationIds.project,
    event: relationIds.event,
    service: relationIds.service,
    guests,
    startDate: body.startDate as string | undefined,
    endDate: body.endDate as string | undefined,
    notes: productPrefix ? `${productPrefix}${userNotes}`.trim() : userNotes || undefined,
    source: (body.source as string | undefined) || 'website',
  }

  const validation = validateBookingInput(bookingInput)
  if (!validation.valid) {
    return Response.json({ errors: validation.errors }, { status: 400 })
  }

  // Тип и источник заявки — из общего правила (`server/booking/bookingRules.ts`),
  // того же, что и `options` полей в коллекции `bookings`.
  const normalizedType = isBookingType(bookingInput.type) ? bookingInput.type : undefined
  if (!normalizedType) {
    return Response.json(
      { errors: [`Поле type должно быть одним из: ${BOOKING_TYPES.join(', ')}`] },
      { status: 400 },
    )
  }

  const normalizedSource = isBookingSource(bookingInput.source) ? bookingInput.source : 'website'

  // Связи должны существовать: «нет такого проекта» — это край (400), а не
  // нарушение внешнего ключа в БД (500). Проверка идёт через общий
  // `findByIdOrNull`: он отличает «документа нет» (null) от «сбой хранилища»
  // (ошибка пробрасывается наверх) — иначе обрыв БД выглядел бы как «нет такого
  // проекта».
  for (const field of Object.keys(BOOKING_RELATIONS) as BookingRelationField[]) {
    const id = relationIds[field]
    if (id === undefined) continue
    const doc = await findByIdOrNull(payload, BOOKING_RELATIONS[field], id)
    if (!doc) {
      return Response.json(
        { errors: [`Поле ${field}: несуществующая запись #${id}`] },
        { status: 400 },
      )
    }
  }

  const bookingData: Omit<Booking, 'id' | 'createdAt' | 'updatedAt'> = {
    customerName: bookingInput.customerName!,
    phone: bookingInput.phone!,
    email: bookingInput.email ?? null,
    type: normalizedType,
    project: bookingInput.project,
    event: bookingInput.event,
    service: bookingInput.service,
    guests: bookingInput.guests ?? null,
    startDate: bookingInput.startDate ?? null,
    endDate: bookingInput.endDate ?? null,
    source: normalizedSource,
    notes: bookingInput.notes ?? null,
    status: 'new',
  }

  let booking: Booking
  try {
    booking = await payload.create({
      collection: 'bookings',
      data: bookingData,
      draft: false,
      overrideAccess: false,
    })
  } catch (error) {
    // Отказ Payload — это «край» (клиент прислал не то: невалидный email,
    // недопустимое значение поля) или предохранитель (лимит из хука коллекции),
    // а не сбой сервера. Local API бросает их прямо в маршрут, и раньше они
    // выходили наружу как 500 — правило проекта «край = 400, а не 500» на этом
    // маршруте не выполнялось. Сбой хранилища (ошибка без кода 4xx) по-прежнему
    // уходит наверх как 500 — маскировать его под «клиент прислал ерунду» нельзя.
    const refusal = payloadRefusal(error)
    if (!refusal) throw error
    return Response.json({ errors: refusal.errors }, { status: refusal.status })
  }

  await sendBookingNotification(bookingInput)

  return Response.json({ id: booking.id })
}
