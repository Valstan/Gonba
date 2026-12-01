import { readIsoTimestamp } from '@/utilities/dates'

export type BookingInput = {
  customerName?: string
  phone?: string
  email?: string
  type?: string
  project?: string
  event?: string
  service?: string
  guests?: number
  startDate?: string
  endDate?: string
  notes?: string
  source?: string
}

export type BookingValidationResult = {
  valid: boolean
  errors: string[]
}

export const validateBookingInput = (input: BookingInput): BookingValidationResult => {
  const errors: string[] = []

  if (!input.customerName) errors.push('customerName is required')
  if (!input.phone) errors.push('phone is required')
  if (!input.type) errors.push('type is required')

  // Даты — по канону проекта (`utilities/dates.ts`), а не через `Date.parse`.
  //
  // Почему: `Date.parse('2026-02-30')` НЕ считается ошибкой — JS молча
  // перекатывает её на 2 марта. Проверка проходила, а строка уходила в колонку
  // `timestamp with time zone` как есть, и Postgres отвечал «значение поля типа
  // date/time вне диапазона» — то есть **500 там, где должен быть 400**.
  // Ровно эту ловушку уже убрали для `?since=` в
  // `app/api/projects/[slug]/chat/route.ts`; здесь маршрут её обходил.
  //
  // Формы принимаются те же, что понимает Postgres: `YYYY-MM-DD`,
  // `YYYY-MM-DDTHH:MM[:SS[.ffffff]]`, то же с пробелом вместо `T`, с зоной
  // `Z`/`±HH:MM`/`±HHMM`. Формулировка ошибки прежняя — контракт ответа не
  // меняется.
  if (input.startDate && !readIsoTimestamp(input.startDate)) {
    errors.push('startDate must be a valid date')
  }

  if (input.endDate && !readIsoTimestamp(input.endDate)) {
    errors.push('endDate must be a valid date')
  }

  return {
    valid: errors.length === 0,
    errors,
  }
}
