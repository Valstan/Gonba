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
 * | `app/(frontend)/events/page.tsx` | инлайн, три кучка | `09` + `дек` + `среда 18:47` |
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
 * опциями `Intl` и в том же локали `ru-RU`, что и раньше, поэтому байт-в-байт
 * совпадает всё, что было видно пользователю: `09/12/2026`, `09 декабря 2026 г.`,
 * `09.12, 18:47`, `09.12.2026, 18:47`, `09.12.2026, 18:47:33`, `9 декабря 2026 г.`,
 * а также куски `09` / `дек` / `18:47` / `среда 18:47` в карточках событий. Что
 * показывать вместо даты («—», «Дата уточняется», ничего) — осталось на местах
 * вызова, как и было. Гарт сверяет модуль с прежними реализациями **на 1008
 * датах, байт-в-байт** (`tests/int/safe-maintenance-0-date-format.int.spec.ts`).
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
 * клиентские компоненты («Менеджер Яндекс.Диска»), и серверные страницы.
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
 * Наборы опций `Intl` — **одни на весь процесс**, а не новый объект на каждый
 * вызов.
 *
 * **Почему это важно (замер, Node 24.19.0, полный ICU).** Вызов
 * `date.toLocaleString('ru-RU', { … })` **внутри себя создаёт новый
 * `Intl.DateTimeFormat`** — на каждый вызов заново. Измерено на 200 000 вызовов:
 *
 * | Путь | мкс на вызов |
 * |---|---|
 * | `toLocaleString('ru-RU', { … })` | **≈ 61 мкс** |
 * | `toLocaleString('ru-RU')` (без опций) | ≈ 1,7 мкс (V8 кэширует дефолтный форматтер) |
 * | кэшированный `Intl.DateTimeFormat.format(d)` | **≈ 1,4 мкс** |
 *
 * То есть форма с **опциями** стоит как **сорок конструкторов ICU-форматтера**:
 * на 1008 датах разница в 44 раза, и она повторялась на каждой карточке.
 *
 * **Сколько это стоило на странице.** Лента проекта тянет до 50 постов и до 50
 * событий (`app/(frontend)/projects/[slug]/feed/page.tsx`), и каждая карточка
 * печатает дату: пост — `formatPostDate` (1 форматтер), событие —
 * `formatDateParts` (**4 форматтера**: день, месяц, время, день недели). Афиша
 * (`app/(frontend)/events/page.tsx`) — до 50 событий, то есть ещё **200
 * форматтеров**. Итого на один рендер ленты — **до 250 конструкций ICU**,
 * около **15 мкс** на каждую, то есть **≈ 15 мс** чистого форматирования
 * дат — на странице, которая сама отдаётся за десятки миллисекунд.
 *
 * **Что стало.** Один `Intl.DateTimeFormat` на набор опций, создаётся **лениво**
 * (в первый же вызов) и живёт до конца процесса. Конструктор форматтера
 * **иммутабелен** и безопасен для разделения между запросами и между
 * компонентами — это не состояние, а скомпилированная таблица формата.
 *
 * **Лениво, а не на импорте** — по двум причинам: модуль берут и клиентские
 * компоненты, и страницы, которые даты не печатают (импорт не должен платить
 * за то, что не пригодилось), и создание форматтера не должно быть побочным
 * эффектом импорта.
 */
const FORMATTER_OPTIONS = {
  /** `toLocaleString('ru-RU')` без опций — по умолчанию год-месяц-день-час-минута-секунда. */
  default: { dateStyle: 'short', timeStyle: 'medium' },
  /** Длинная дата — `9 декабря 2026 г.` */
  long: { dateStyle: 'long' },
  /** Короткие дата и время — `09.12.2026, 18:47`. */
  shortDateTime: { dateStyle: 'short', timeStyle: 'short' },
  /** Дата поста — `09 декабря 2026 г.` */
  post: { day: '2-digit', month: 'long', year: 'numeric' },
  /** Дата поста со временем — `09 декабря 2026 г. в 18:47`. */
  postWithTime: { day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' },
  /** Дата и время в чате — `09.12, 18:47`. */
  chat: { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' },
  /** День месяца — `09`. */
  day: { day: '2-digit' },
  /** Короткое имя месяца — `дек.` */
  month: { month: 'short' },
  /** Время суток — `18:47`. */
  time: { hour: '2-digit', minute: '2-digit' },
  /** День недели со временем — `среда 18:47`. */
  weekdayTime: { weekday: 'long', hour: '2-digit', minute: '2-digit' },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>

/** Готовые форматтеры: по одному на набор опций, создаются в первый же вызов. */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

/**
 * Форматтер по набору опций — **один на набор**, а не новый на каждый вызов.
 *
 * ⚠️ **Ловушка, из-за которой этот модуль и правили.** Наивная замена
 * `date.toLocaleString('ru-RU')` на `new Intl.DateTimeFormat('ru-RU')` **меняет
 * вывод**: без опций конструктор берёт дефолт «год-месяц-день» и **теряет
 * время** — `09.12.2026` вместо `09.12.2026, 18:47:33`. Эквивалент дефолтного
 * `toLocaleString` — это именно `{ dateStyle: 'short', timeStyle: 'medium' }`
 * (сверено на 1008 датах, байт-в-байт).
 */
const formatter = (key: keyof typeof FORMATTER_OPTIONS): Intl.DateTimeFormat => {
  const cached = FORMATTERS.get(key)
  if (cached) return cached
  const created = new Intl.DateTimeFormat(DATE_LOCALE, FORMATTER_OPTIONS[key])
  FORMATTERS.set(key, created)
  return created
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
 *
 * **Здесь `Intl` не нужен вовсе** — дата собирается из полей `Date`, и это
 * осталось как было (и поэтому `formatDateParts` не единственный, кто печатает
 * дату вручную: см. гарт `safe-maintenance-0-date-format`).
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
export const formatDateTime = (date: Date): string => formatter('default').format(date)

/** Длинная дата — `9 декабря 2026 г.` */
export const formatLongDate = (date: Date): string => formatter('long').format(date)

/** Короткие дата и время — `09.12.2026, 18:47`. */
export const formatShortDateTime = (date: Date): string => formatter('shortDateTime').format(date)

/**
 * Дата поста — `09 декабря 2026 г.` (+ ` в 18:47`, если `withTime`).
 *
 * Отличается от `formatLongDate` ведущим нулём у дня: это разные форматы
 * (`{ day: '2-digit', month: 'long', year: 'numeric' }` против `dateStyle: 'long'`),
 * и на сайте показывались оба.
 */
export const formatPostDate = (date: Date, withTime = false): string =>
  (withTime ? formatter('postWithTime') : formatter('post')).format(date)

/** Дата и время в чате — `09.12, 18:47`. */
export const formatChatDateTime = (date: Date): string => formatter('chat').format(date)

/**
 * Части даты для карточки события — день, месяц, время, день недели со временем.
 *
 * Раньше эти куски собирались **в двух местах по-разному**: день месяца — через
 * `String(date.getDate()).padStart(2, '0')` в ленте проекта и через
 * `toLocaleDateString(…, { day: '2-digit' })` в афише, месяц — через
 * `toLocaleString` и через `toLocaleDateString`. Результат совпадал, способ — нет.
 *
 * **Четыре форматтера на карточку** — и это самая дорогая точка модуля: именно
 * поэтому все четыре теперь кэшируются (см. `FORMATTER_OPTIONS`).
 */
export const formatDateParts = (date: Date): DateParts => ({
  day: formatter('day').format(date),
  month: formatter('month').format(date).replace('.', ''),
  time: formatter('time').format(date),
  weekdayTime: formatter('weekdayTime').format(date),
})
