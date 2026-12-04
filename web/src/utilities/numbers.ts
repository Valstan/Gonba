/**
 * Нормализация целых чисел из входа (query-параметры, тело запроса).
 *
 * **Зачем.** Число, пришедшее от клиента, — это строка. Дальше оно уходит в SQL
 * (`LIMIT`/`OFFSET`) или в арифметику пагинации, и любое «не число» обязано
 * превратиться в заранее оговорённое значение, а не в `NaN`.
 *
 * **Что было.** Одну и ту же задачу решали три копии:
 *
 *   - `/api/vk-import/queue` — `Math.max(1, Math.min(200, Number(...)))`.
 *     `Number('abc')` — это `NaN`, а `Math.min`/`Math.max` `NaN` не гасят: он
 *     уезжает в Payload (`sanitizedLimit = limit ?? 10`, `NaN` не nullish → проходит)
 *     → в SQL `LIMIT nan` → Postgres: «столбец "nan" не существует» → 500;
 *   - `/api/projects/[slug]/chat` — `Number.parseInt` + `Number.isFinite` (работает);
 *   - `/api/yadisk-api/sync` — локальный `normalizeNumber` (работает, но `Number(null)`
 *     — это `0`, поэтому заявленный дефолт в GET-варианте не срабатывал никогда:
 *     без параметров `limit` становился `1`, а не `50`).
 *
 * Здесь — одна реализация с явным контрактом:
 *
 *   - значение, которое не является конечным числом (`'abc'`, `''`, `null`,
 *     `undefined`, `true`, объект, массив) → `fallback`;
 *   - иначе дробная часть отбрасывается (`1.9` → `1`), значение зажимается в
 *     `[min, max]`.
 *
 * Два входа: `readBoundedInt` — число с границами (для `limit`/`page`), и
 * `readFiniteNumber` — «число или ничего» (для id и счётчиков, где «значения
 * нет» — это `null`, а не дефолт). Оба построены на одном разборе строки, и
 * оба **никогда** не возвращают `NaN` или `Infinity`.
 *
 * Модуль намеренно без `server-only` и без зависимостей: его берут и серверные
 * маршруты, и код, исполняемый вне Next-сборки.
 */

export type BoundedIntOptions = {
  /** Значение, если на входе не число. */
  fallback: number
  /** Нижняя граница (включительно). */
  min: number
  /** Верхняя граница (включительно). По умолчанию — без ограничения. */
  max?: number
}

/**
 * Конечное число из значения входа; `null`, если это не число.
 *
 * Единственное место, где «строка → число» вообще происходит. Отдельный
 * экспорт, потому что разбор числа нужен в двух видах: с зажимом в границы
 * (`readBoundedInt` — для `limit`/`page`) и без зажима, «число или ничего»
 * (для id и счётчиков, где «значения нет» — это `null`, а не дефолт).
 *
 * **Почему `Number.isFinite`, а не `!Number.isNaN`.** `Number('1e999')` — это
 * `Infinity`, и `Infinity` — не `NaN`, то есть проверка «не NaN» его
 * пропускала. Такое значение — не ни id, ни количество: Payload такие
 * значения не отсекает (`isNumber` и `isValidID` смотрят на `!Number.isNaN`),
 * и они доезжают до БД, где становятся либо нарушением внешнего ключа, либо
 * бессмысленным `numeric` в колонке.
 */
export function readFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null

  const trimmed = value.trim()
  if (trimmed === '') return null

  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Положительное целое из значения входа: **число** или **числовая строка**.
 *
 * **Зачем отдельный вход, если есть `readFiniteNumber`.** `Number(value)`
 * приводит к числу **любой** тип, и это опасно там, где значение — идентификатор:
 *
 *   - `Number(true) === 1` — булево «да» становится id **#1**;
 *   - `Number([5]) === 5` — массив из одного элемента становится его значением;
 *   - `Number(['5']) === 5` — то же для массива со строкой.
 *
 * На разрушающих маршрутах (`/api/media/force-delete`, `/api/media/replace`)
 * это было не «лишнее приняли», а **удаление не того файла**: тело
 * `{"id": true}` удаляло медиафайл **#1**, а `{"id": [5]}` — **#5**. Проверка
 * `Number.isInteger` такое не отсекала, потому что к моменту проверки значение
 * уже было числом.
 *
 * **Контракт.** Число (`12`) и числовая строка (`'12'`, `' 12 '`, `'12.0'`) —
 * принимаются: маршруты исторически принимают строковые id, и это менять
 * незачем. Всё остальное (`true`, `[5]`, `null`, объект, `''`, `'abc'`,
 * `'Infinity'`) — `null`, то есть «значения нет».
 *
 * Отличие от `readIntegerId` (`utilities/requestBody.ts`): тот принимает
 * **только** число — потому что его вызывающие (UGC-маршруты) получают id из
 * JSON-тела, где клиент присылает именно число. Здесь контракт шире.
 */
export function readPositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value !== 'string') return null

  const trimmed = value.trim()
  if (trimmed === '') return null

  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Целое число из значения входа в заданных границах.
 *
 * Никогда не возвращает `NaN` и `Infinity` — это и есть весь смысл хелпера.
 */
export function readBoundedInt(value: unknown, options: BoundedIntOptions): number {
  const { fallback, min } = options
  const max = options.max ?? Number.POSITIVE_INFINITY

  const parsed = readFiniteNumber(value)
  if (parsed === null) return fallback

  const truncated = Math.trunc(parsed)
  if (truncated < min) return min
  if (truncated > max) return max
  return truncated
}
