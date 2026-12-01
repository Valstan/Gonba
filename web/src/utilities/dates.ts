/**
 * Валидация даты, пришедшей параметром запроса (например, `since` в ленте чата).
 *
 * **Зачем.** Дата-параметр уходит в SQL как есть: Payload проверяет пути и
 * операторы запроса, но **не значения** (`database/queryValidation/` смотрит на
 * `where`, а не на содержимое условия), поэтому мусорная строка доезжает до
 * Postgres. Дальше это 500:
 *
 *   - `since=garbage`     → «неверный синтаксис для типа timestamp with time zone: "garbage"»;
 *   - `since=2026-02-30`  → «значение поля типа date/time вне диапазона: "2026-02-30"».
 *
 * Второй случай коварнее: `Date.parse('2026-02-30')` в JS НЕ считает дату
 * ошибочной — он молча перекатывает её на 2 марта. Поэтому проверка здесь не
 * «похоже на дату», а разбор полей с проверкой диапазонов.
 *
 * **Что принимается.** Ровно те формы, которые понимает Postgres:
 * `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM[:SS[.ffffff]]` и то же с пробелом вместо
 * `T`, с часовым поясом `Z`/`±HH:MM`/`±HHMM` (|смещение| ≤ 15:59).
 *
 * **Что возвращается.** Та же строка (с обрезанными краями), без переформатирования:
 * Postgres должен получить ровно то, что прислал клиент, — иначе смещение
 * часового пояса уехало бы (JS и Postgres по-разному понимают даты без зоны).
 *
 * Модуль намеренно без `server-only` и без зависимостей.
 */

/** `YYYY-MM-DD` + необязательное время, минуты, секунды, доли секунды и зона. */
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?([Zz]|[+-]\d{2}:?\d{2})?)?$/

/** Число дней в месяце (пролептический григорианский календарь, как в Postgres). */
function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return leap ? 29 : 28
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

/**
 * Дата-параметр как строка, готовая к отправке в SQL.
 *
 * `null`, если значение не является датой в понимании Postgres. Вызывающий
 * решает, что с этим делать (обычно 400 — это «край», а не сбой).
 */
export function readIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null

  const trimmed = value.trim()
  if (trimmed === '') return null

  const match = TIMESTAMP_RE.exec(trimmed)
  if (!match) return null

  const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw, offsetRaw] = match

  const year = Number(yearRaw)
  const month = Number(monthRaw)
  const day = Number(dayRaw)

  // Postgres начинает с 0001 (года «до нашей эры» в его календаре — это 0001 BC).
  if (year < 1 || month < 1 || month > 12) return null
  if (day < 1 || day > daysInMonth(year, month)) return null

  if (hourRaw !== undefined) {
    const hour = Number(hourRaw)
    const minute = Number(minuteRaw)
    const second = secondRaw === undefined ? 0 : Number(secondRaw)

    // Postgres допускает 24:00:00 (полночь следующих суток) и leap second 23:59:60.
    const isEndOfDay = hour === 24 && minute === 0 && second === 0
    if (hour > 24 || (!isEndOfDay && hour > 23)) return null
    if (minute > 59) return null
    if (second > 60) return null
  }

  if (offsetRaw && offsetRaw !== 'Z' && offsetRaw !== 'z') {
    const offsetHours = Number(offsetRaw.slice(1, 3))
    const offsetMinutes = Number(offsetRaw.slice(-2))
    // Postgres: смещение часового пояса вне диапазона (|offset| ≤ 15:59).
    if (offsetHours > 15 || offsetMinutes > 59) return null
  }

  return trimmed
}
