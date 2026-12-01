import configPromise from '@payload-config'
import { getPayload } from 'payload'

import type { Booking } from '@/payload-types'
import { validateBookingInput } from '@/server/booking/validateBooking'
import { sendBookingNotification } from '@/server/notifications/sendBookingNotification'
import { rateLimit } from '@/server/rate-limit/fixedWindow'
import { clientIp } from '@/server/ugc/ugc'
import { readFiniteNumber } from '@/utilities/numbers'
import { readJsonObject } from '@/utilities/requestBody'

export async function POST(request: Request) {
  // Анти-абьюз публичной записи (F5 из аудита write-authz): 20 заявок / 10 мин / IP.
  const rl = rateLimit(`bookings:${clientIp(request.headers)}`, 20, 10 * 60 * 1000)
  if (!rl.ok) {
    return Response.json(
      { error: 'Слишком много заявок. Попробуйте позже.' },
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

  // Числа из тела — по канону проекта (`utilities/numbers.ts`), без локальной
  // копии. Прежний локальный `toNumber` проверял строковую ветку только на
  // `Number.isNaN`, а `Number('1e999')` — это `Infinity`, и `Infinity` — не
  // `NaN`. Такое значение — не ни id, ни количество: Payload его не отсекает
  // (`isNumber`/`isValidID` смотрят на `!Number.isNaN`), и оно доезжало до
  // базы (нарушение внешнего ключа по relationship-id либо бессмысленный
  // `numeric` в `guests`). В тексте заявки это было видно без всякой базы:
  // `productId: '1e999'` давал notes «Товар #Infinity».
  const toNumber = (value: unknown) => readFiniteNumber(value) ?? undefined

  const productId = toNumber(body.productId)
  const productPrefix = productId ? `Товар #${productId}\n` : ''
  const userNotes = typeof body.notes === 'string' ? body.notes : ''

  const bookingInput = {
    customerName: body.customerName as string | undefined,
    phone: body.phone as string | undefined,
    email: body.email as string | undefined,
    type: body.type as string | undefined,
    project: body.project as string | undefined,
    event: body.event as string | undefined,
    service: body.service as string | undefined,
    guests: toNumber(body.guests),
    startDate: body.startDate as string | undefined,
    endDate: body.endDate as string | undefined,
    notes: productPrefix ? `${productPrefix}${userNotes}`.trim() : userNotes || undefined,
    source: (body.source as string | undefined) || 'website',
  }

  const validation = validateBookingInput(bookingInput)
  if (!validation.valid) {
    return Response.json({ errors: validation.errors }, { status: 400 })
  }

  const bookingTypes = ['event', 'service', 'stay', 'tour', 'other'] as const
  const bookingSources = ['phone', 'website', 'other', 'vk', 'telegram'] as const

  const normalizedType = bookingTypes.includes(bookingInput.type as (typeof bookingTypes)[number])
    ? (bookingInput.type as (typeof bookingTypes)[number])
    : undefined

  if (!normalizedType) {
    return Response.json(
      { errors: ['Поле type должно быть одним из: event, service, stay, tour, other'] },
      { status: 400 },
    )
  }

  const normalizedSource = bookingSources.includes(bookingInput.source as (typeof bookingSources)[number])
    ? (bookingInput.source as (typeof bookingSources)[number])
    : 'website'

  const bookingData: Omit<Booking, 'id' | 'createdAt' | 'updatedAt'> = {
    customerName: bookingInput.customerName!,
    phone: bookingInput.phone!,
    email: bookingInput.email ?? null,
    type: normalizedType,
    project: toNumber(bookingInput.project),
    event: toNumber(bookingInput.event),
    service: toNumber(bookingInput.service),
    guests: bookingInput.guests ?? null,
    startDate: bookingInput.startDate ?? null,
    endDate: bookingInput.endDate ?? null,
    source: normalizedSource,
    notes: bookingInput.notes ?? null,
    status: 'new',
  }

  const booking = await payload.create({
    collection: 'bookings',
    data: bookingData,
    draft: false,
    overrideAccess: false,
  })

  await sendBookingNotification(bookingInput)

  return Response.json({ id: booking.id })
}
