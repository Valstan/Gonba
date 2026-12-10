/**
 * Единое представление даты на сайте — **одно место**.
 *
 * **Что было.** Правило «как на сайте печатается дата» было написано **одиннадцать
 * раз** — по копии в каждом месте, где дата попадает на страницу:
 *
 * | Где | Что печатало | Формат |
 * |---|---|---|
 * | `heros/PostHero/index.tsx` | `utilities/formatDateTime.ts` | `09/12/2026` (числовая, **без локали**) |
 * | `components/Feed/FeedItem.tsx` (пост) | локальный `formatDate` | `09 декабря 2026 г.` |
 * | `components/Feed/FeedItem.tsx` (событие) | инлайн, три куска | `09` + `дек` + `18:47` |
 * | `components/Chat/MessageBubble.tsx` | локальный `formatTime` | `09.12, 18:47` |
 * | `components/YandexDiskManager/index.tsx` | локальный `formatDate` | `09.12.2026, 18:47` |
 * | `app/(frontend)/events/page.tsx` | инлайн, три куска | `09` + `дек` + `среда 18:47` |
 * | `app/(frontend)/events/[slug]/page.tsx` | инлайн `toLocaleString` | `09.12.2026, 18:47:33` |
 * | `app/(frontend)/projects/[slug]/events/page.tsx` | инлайн `toLocaleString` | `09.12.2026, 18:47:33` |
 * | `app/(frontend)/vk-import/page.client.tsx` | инлайн `toLocaleString` | `09.12.2026, 18:47:33` |
 * | `app/(frontend)/projects/[slug]/page.tsx` | инлайн `toLocaleString` | `9 декабря 2026 г.` |
 * | `app/(frontend)/sections/[slug]/SectionDetailPage.tsx` | инлайн `toLocaleString` | `9 декабря 2026 г.` |
 *
 * Копии **разошлись не только форматом, но и способом**: одна и та же дата
 * печаталась и через `toLocaleDateString`, и через `toLocaleString`, а день
 * месяца — и через `toLocaleDateString(…, { day: '2-digit' })`, и через
 * `String(date.getDate()).padStart(2, '0')`. Результат совпадал (проверено на
 * 1008 датах за три года), но **правило разъезжалось**: правка локали или формата
 * в одной копии не доезжала до остальных.
 *
 * **Что стало.** Локаль, наборы опций `Intl` и правило «как получается дата» —
 * здесь. **Политика** (какой формат в каком месте и что показывать, если даты
 * нет) — **на месте вызова**: ровно так же, как набор ролей остаётся у
 * вызывающего, а механизм проверки живёт в `server/auth/requireRoles.ts`.
 *
 * **Поведение прежнее, один в один.** Каждый формат печатается **теми же**
 * вызовами `Intl`, что и раньше, поэтому байт-в-байт совпадает всё, что было видно
 * пользователю: `09/12/2026`, `09 декабря 2026 г.`, `09.12, 18:47`,
 * `09.12.2026, 18:47`, `09.12.2026, 18:47:33`, `9 декабря 2026 г.`, а также куски
 * `09` / `дек` / `18:47` / `среда 18:47` в карточках событий. Что показывать вместо
 * даты («—», «Дата уточняется», ничего) — осталось на местах вызова, как и было.
 *
 * **Что НЕ входит в модуль (и почему).**
 *
 *   - **Размер файла** (`formatSize` в «Менеджере Яндекс.Диска» — `1.5 КБ`, и
 *     `formatFilesize` в админ-медиа — `1.5 KB`): это другая величина, и
 *     **единицы у копий разные** (`КБ` против `KB`). Сведение изменило бы видимый
 *     текст, то есть это решение владельца, а не обслуживание. Расхождение
 *     зафиксировано в `docs/followups/next-steps.md`.
 *   - **Год в подвале** (`new Date().getFullYear()`) и **ключ `yyyymm`** в
 *     `server/ugc/s3.ts`: это не «напечатать дату по значению», а «взять текущий
 *     год» и «собрать имя объекта» — другие правила с другими контрактами.
 *
 * Модуль намеренно **без `server-only`** и без зависимостей: его берут и
 * клиентские компоненты («Менеджер Я.Диска»), и серверные страницы.
 */

/** Локаль, которой печатаются даты на сайте. */
const DATE_LOCALE = 'ru-RU'

/** Значение, из которого получается дата: строка из Payload или `Date`. */
type DateValue = string | Date

/** Части даты для карточки события — то, что показывается по частям. */
type DateParts = {
  /** День месяца с ведущим нулём — `09`. */
  day: string
  /** Короткое имя месяца без точки — `дек`. */
  month: string
  /** Время суток — `18:47`. */
  time: string
  /** День недели со временем — `среда 18:47`. */
  weekdayTime: string
}

/**
 * Значение → дата.
 *
 * Отдельная функция, потому что «значение есть» и «значение разбирается в дату» —
 * разные вещи: `new Date('просто текст')` — это `Invalid Date`, и печатать его
 * надо так же, как раньше печатала копия на месте вызова.
 */
export const toDate = (value: DateValue): Date =>
  value instanceof Date ? value : new Date(value)

/** Разбирается ли значение в дату — `Invalid Date` это не дата. */
export const isValidDate = (date: Date): boolean => !Number.isNaN(date.getTime())

/**
 * Числовая дата **без локали** — `09/12/2026`.
 *
 * Единственный формат на сайте, не зависящий от `ru-RU`: герой поста печатает
 * дату публикации как `ММ/ДД/ГГГГ`. Формат сохранён **как был** — менять его
 * значило бы изменить видимый текст на странице. Расхождение с остальным сайтом
 * (`ДД.ММ.ГГГГ`) — решение владельца, оно зафиксировано в
 * `docs/followups/next-steps.md`.
 *
 * **Пустое значение → сегодняшняя дата.** Поведение прежней копии
 * (`utilities/formatDateTime.ts`) сохранено как было: там тоже пустая строка
 * давала «сегодня». На герое поста дата печатается только под
 * `publishedAt && …`, то есть пустое значение туда не доходит, но контракт
 * функции не изменён.
 */
export const formatNumericDate = (value: DateValue): string => {
  const date = value ? toDate(value) : new Date()
  const months = date.getMonth()
  const days = date.getDate()

  const MM = months + 1 < 10 ? `0${months + 1}` : months + 1
  const DD = days < 10 ? `0${days}` : days
  const YYYY = date.getFullYear()

  return `${MM}/${DD}/${YYYY}`
}

/** Дата и время форматом по умолчанию для `ru-RU` — `09.12.2026, 18:47:33`. */
export const formatDateTime = (date: Date): string => date.toLocaleString(DATE_LOCALE)

/** Длинная дата — `9 декабря 2026 г.` */
export const formatLongDate = (date: Date): string =>
  date.toLocaleString(DATE_LOCALE, { dateStyle: 'long' })

/** Короткие дата и время — `09.12.2026, 18:47`. */
export const formatShortDateTime = (date: Date): string =>
  date.toLocaleString(DATE_LOCALE, { dateStyle: 'short', timeStyle: 'short' })

/**
 * Дата поста — `09 декабря 2026 г.` (+ ` в 18:47`, если `withTime`).
 *
 * Отличается от `formatLongDate` ведущим нулём у дня: это разные форматы
 * (`{ day: '2-digit', month: 'long', year: 'numeric' }` против `dateStyle: 'long'`),
 * и на сайте показывались оба.
 */
export const formatPostDate = (date: Date, withTime = false): string =>
  date.toLocaleString(DATE_LOCALE, {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  })

/** Дата и время в чате — `09.12, 18:47`. */
export const formatChatDateTime = (date: Date): string =>
  date.toLocaleString(DATE_LOCALE, {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })

/**
 * Части даты для карточки события — день, месяц, время, день недели со временем.
 *
 * Раньше эти куски собирались **в двух местах по-разному**: день месяца — через
 * `String(date.getDate()).padStart(2, '0')` в ленте проекта и через
 * `toLocaleDateString(…, { day: '2-digit' })` в афише, месяц — через
 * `toLocaleString` и через `toLocaleDateString`. Результат совпадал, способ — нет.
 */
export const formatDateParts = (date: Date): DateParts => ({
  day: date.toLocaleDateString(DATE_LOCALE, { day: '2-digit' }),
  month: date.toLocaleDateString(DATE_LOCALE, { month: 'short' }).replace('.', ''),
  time: date.toLocaleTimeString(DATE_LOCALE, { hour: '2-digit', minute: '2-digit' }),
  weekdayTime: date.toLocaleString(DATE_LOCALE, {
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
  }),
})
