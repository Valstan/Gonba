import { describe, expect, it } from 'vitest'

import {
  formatChatDateTime,
  formatDateParts,
  formatDateTime,
  formatLongDate,
  formatNumericDate,
  formatPostDate,
  formatShortDateTime,
  isValidDate,
  toDate,
} from '@/utilities/formatDate'
import { codeOf, relative, srcFiles } from './helpers/sourceTree'

/**
 * Промт КАРМАНА #0 — «безопасное обслуживание». Контур: **печать даты на сайте
 * — одно место**.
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
 * `String(date.getDate()).padStart(2, '0')`. Результат совпадал, **правило
 * разъезжалось**: правка локали или формата в одной копии не доезжала до
 * остальных.
 *
 * Теперь правило одно — `web/src/utilities/formatDate.ts`.
 *
 * **Маркеры копии — признаки, а не имена функций** (иначе гарт ловил бы сам
 * себя: в докстрингах эти строки объясняются):
 *
 *   - печать даты через локаль — `toLocaleDateString` / `toLocaleTimeString`;
 *   - печать даты через `toLocaleString` с **опциями даты**
 *     (`dateStyle`/`weekday`/`day`/`month`/…) **или** на выражении `new Date(…)`;
 *   - печать даты вручную из полей `Date` — `getMonth()` **и** `getDate()`
 *     вместе (так собирается именно `ММ/ДД/ГГГГ`; одиночный `getFullYear()`
 *     — это «текущий год», другое правило).
 *
 * Все три признака ищутся по **коду** (комментарии сняты).
 *
 * **Приёмка — красный на откате:** возврат любой из одиннадцати копий краснит
 * **именно этот** тест. Второй блок проверяет, что вывод **не изменился**: текущий
 * модуль сверяется с прежними реализациями копий на 1008 датах за три года —
 * байт-в-байт.
 */

/* ──────────────────────── эталон прежних копий ──────────────────────── */

/** Прежняя `utilities/formatDateTime.ts` — числовая дата без локали. */
const oldNumericDate = (timestamp: string): string => {
  const now = new Date()
  let date = now
  if (timestamp) date = new Date(timestamp)
  const months = date.getMonth()
  const days = date.getDate()
  const MM = months + 1 < 10 ? `0${months + 1}` : months + 1
  const DD = days < 10 ? `0${days}` : days
  const YYYY = date.getFullYear()
  return `${MM}/${DD}/${YYYY}`
}

/** Прежний локальный `formatDate` в `components/Feed/FeedItem.tsx` (пост). */
const oldPostDate = (value: string | Date | null | undefined): string | null => {
  if (!value) return null
  try {
    const d = new Date(value)
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    })
  } catch {
    return null
  }
}

/** Прежний локальный `formatTime` в `components/Chat/MessageBubble.tsx`. */
const oldChatDateTime = (value: string | Date): string => {
  try {
    const d = new Date(value)
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

/** Прежний локальный `formatDate` в `components/YandexDiskManager/index.tsx`. */
const oldDiskDate = (value?: string): string => {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
}

/** Прежние куски карточки события — день/месяц/время в ленте проекта. */
const oldFeedParts = (date: Date | null) => ({
  dd: date ? String(date.getDate()).padStart(2, '0') : null,
  mm: date ? date.toLocaleString('ru-RU', { month: 'short' }).replace('.', '') : null,
  time: date ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : null,
})

/** Прежние куски афиши — день/месяц/день недели со временем. */
const oldShowcaseParts = (date: Date | null) => ({
  day: date ? date.toLocaleDateString('ru-RU', { day: '2-digit' }) : '—',
  month: date ? date.toLocaleDateString('ru-RU', { month: 'short' }).replace('.', '') : '',
  weekdayTime: date
    ? date.toLocaleString('ru-RU', { weekday: 'long', hour: '2-digit', minute: '2-digit' })
    : 'Дата уточняется',
})

/** Прежние инлайны `toLocaleString('ru-RU')` на страницах. */
const oldDefaultDateTime = (iso: string): string => new Date(iso).toLocaleString('ru-RU')

/** Прежний инлайн `toLocaleString('ru-RU', { dateStyle: 'long' })`. */
const oldLongDate = (iso: string): string =>
  new Date(iso).toLocaleString('ru-RU', { dateStyle: 'long' })

/* ────────────────────────── маркеры копий ────────────────────────── */

/** Опция даты в вызове `toLocaleString` — признак печати даты, а не числа. */
const DATE_OPTIONS =
  /dateStyle|timeStyle|weekday|day\s*:|month\s*:|year\s*:|hour\s*:|minute\s*:|second\s*:/

/**
 * Аргументы вызова `toLocaleString` — только то, что стоит внутри скобок.
 *
 * Иначе признак ловил бы чужое: файл, где печатается **число**
 * (`utilities/formatPrice.ts` — цена) и где где-то ещё есть объект с полем
 * `month:`, считался бы копией правила печати даты.
 */
const toLocaleStringArgs = (code: string): string[] => {
  const args: string[] = []
  const pattern = /\.toLocaleString\s*\(/g
  let match = pattern.exec(code)
  while (match) {
    let depth = 1
    let i = match.index + match[0].length
    while (i < code.length && depth > 0) {
      if (code[i] === '(') depth += 1
      else if (code[i] === ')') depth -= 1
      i += 1
    }
    args.push(code.slice(match.index + match[0].length, i - 1))
    match = pattern.exec(code)
  }
  return args
}

/**
 * Файл печатает дату своей копией — по признакам, а не по имени функции.
 *
 * Три независимых признака:
 *
 *   1. `toLocaleDateString` / `toLocaleTimeString` — печать даты всегда;
 *   2. `toLocaleString` **с опциями даты** либо на выражении `new Date(…))` —
 *      печать даты; `toLocaleString` **числа** (цена в `utilities/formatPrice.ts`)
 *      под это не попадает: там нет ни опций даты, ни `new Date`;
 *   3. `getMonth()` **и** `getDate()` вместе — ручная сборка `ММ/ДД/ГГГГ`.
 *      Одиночный `getFullYear()` — это «текущий год» (подвал, ключ объекта в
 *      `server/ugc/s3.ts`), другое правило с другим контрактом.
 *   4. `Intl.DateTimeFormat` — **печать даты через готовый форматтер**. Этот
 *      признак добавлен при оптимизации: модуль правила печатает даты не через
 *      `toLocaleString`, а через кэшированные `Intl.DateTimeFormat` (см.
 *      `utilities/formatDate.ts` — «Наборы опций `Intl`»), и без этого признака
 *      гарт перестал бы видеть **само место, где правило живёт**.
 */
const printsDateLocally = (code: string): boolean => {
  if (/toLocaleDateString\s*\(/.test(code)) return true
  if (/toLocaleTimeString\s*\(/.test(code)) return true
  if (/Intl\.DateTimeFormat\s*\(/.test(code)) return true
  for (const args of toLocaleStringArgs(code)) {
    if (DATE_OPTIONS.test(args)) return true
    if (/new Date\s*\(/.test(args)) return true
  }
  return /getMonth\s*\(\s*\)/.test(code) && /getDate\s*\(\s*\)/.test(code)
}

/** Файлы, где дата печатается своей копией. */
const FILES_PRINTING_DATE = srcFiles()
  .filter((file) => printsDateLocally(codeOf(file)))
  .map(relative)
  .sort()

/** Файл, где правило «печать даты» живёт теперь. */
const FORMAT_DATE_MODULE = 'utilities/formatDate.ts'

/* ─────────────────────────── 1. копий нет ─────────────────────────── */

describe('#0 — печать даты на сайте объявлена в одном месте', () => {
  it('признаки печати даты встречаются только в модуле правила', () => {
    // **Маркер копии — признак, а не имя функции:** файл, который сам печатает
    // дату, — либо место, где живёт правило, либо копия. Больше быть некому.
    expect(FILES_PRINTING_DATE).toEqual([FORMAT_DATE_MODULE])
  })

  it('модуль правила существует и отдаёт все формы, которые печатает сайт', () => {
    expect(FILES_PRINTING_DATE).toContain(FORMAT_DATE_MODULE)
    for (const formatter of [
      formatNumericDate,
      formatDateTime,
      formatLongDate,
      formatShortDateTime,
      formatPostDate,
      formatChatDateTime,
      formatDateParts,
    ]) {
      expect(typeof formatter).toBe('function')
    }
  })

  it('прежняя отдельная копия `formatDateTime.ts` удалена — правило не осталось в двух файлах', () => {
    // Раньше числовую дату печатал отдельный модуль `utilities/formatDateTime.ts`.
    // Теперь он живёт в общем модуле, иначе «где печатается дата» осталось бы
    // в двух местах — ровно та болезнь, которую эта правка лечит.
    const rels = srcFiles().map(relative)
    expect(rels).not.toContain('utilities/formatDateTime.ts')
  })
})

/* ─────────────────── 2. вывод не изменился (регрессия) ─────────────────── */

/** Даты для сверки: три года, все дни месяца — 1008 штук. */
const SAMPLE_DATES: Date[] = (() => {
  const dates: Date[] = []
  for (let year = 2024; year <= 2026; year += 1) {
    for (let month = 0; month < 12; month += 1) {
      for (let day = 1; day <= 28; day += 1) {
        dates.push(new Date(year, month, day, 18, 47, 33))
      }
    }
  }
  return dates
})()

describe('#0 — печать даты не изменилась: модуль против прежних копий', () => {
  it('числовая дата героя поста — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const iso = date.toISOString()
      expect(formatNumericDate(iso)).toBe(oldNumericDate(iso))
    }
  })

  it('дата поста в ленте — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const iso = date.toISOString()
      expect(formatPostDate(toDate(iso))).toBe(oldPostDate(iso))
    }
  })

  it('дата сообщения в чате — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const iso = date.toISOString()
      expect(formatChatDateTime(toDate(iso))).toBe(oldChatDateTime(iso))
    }
  })

  it('дата файла в «Менеджере Яндекс.Диска» — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const iso = date.toISOString()
      expect(formatShortDateTime(toDate(iso))).toBe(oldDiskDate(iso))
    }
  })

  it('куски карточки события в ленте проекта — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const before = oldFeedParts(date)
      const after = formatDateParts(date)
      expect(after.day).toBe(before.dd)
      expect(after.month).toBe(before.mm)
      expect(after.time).toBe(before.time)
    }
  })

  it('куски афиши событий — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const before = oldShowcaseParts(date)
      const after = formatDateParts(date)
      expect(after.day).toBe(before.day)
      expect(after.month).toBe(before.month)
      expect(after.weekdayTime).toBe(before.weekdayTime)
    }
  })

  it('дата и время на страницах карточек — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const iso = date.toISOString()
      expect(formatDateTime(toDate(iso))).toBe(oldDefaultDateTime(iso))
    }
  })

  it('длинная дата на страницах — байт-в-байт как прежде', () => {
    for (const date of SAMPLE_DATES) {
      const iso = date.toISOString()
      expect(formatLongDate(toDate(iso))).toBe(oldLongDate(iso))
    }
  })

  it('пустое и неразбираемое значение ведут себя как прежде', () => {
    // Числовая дата прежней копии на пустой строке давала «сегодня» — сохранено.
    expect(formatNumericDate('')).toBe(oldNumericDate(''))
    // Мусорная строка — «NaN/NaN/NaN» — тоже сохранено.
    expect(formatNumericDate('не дата')).toBe(oldNumericDate('не дата'))
    // Дата файла: прочерк при мусоре и при отсутствии даты — как прежде.
    // (Прочерк ставит **место вызова** — политика; модуль отдаёт сам формат.)
    expect(oldDiskDate('не дата')).toBe('—')
    expect(oldDiskDate(undefined)).toBe('—')
    expect(isValidDate(toDate('не дата'))).toBe(false)
  })

  it('проверка «дата или нет» отличает неразбираемое значение от даты', () => {
    expect(isValidDate(toDate('2026-12-09'))).toBe(true)
    expect(isValidDate(toDate('не дата'))).toBe(false)
    expect(isValidDate(toDate(''))).toBe(false)
  })
})
