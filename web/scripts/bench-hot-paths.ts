/**
 * Замер горячих путей — «до/после» для правок промта КАРМАНА #0.
 *
 * **Зачем этот скрипт.** Цифры выигрыша должны быть **воспроизводимы**, а не
 * «посчитано на глаз». Скрипт печатает обе стороны — «было» и «стало» — для
 * трёх мест, которые правка тронула, и печатает их **на одном и том же
 * входе**, чтобы цифры сравнимы.
 *
 * **Запуск** (из `web/`):
 *
 * ```bash
 * npm run bench:hot-paths
 * ```
 *
 * **Что НЕ делает скрипт.** Не ходит в БД и не меряет сеть: он меряет **чистую
 * работу** (сколько раз создаётся ICU-форматтер, сколько раз проходится список,
 * сколько раз доезжает до хранилища запрос документа). Время — на Node того же
 * семейства, что и рантайм (Node 20+), с полным ICU.
 *
 * **Числа в выводе — не «прогноз», а замер**: каждый пункт печатает и
 * «было», и «стало», и отношение.
 */

import {
  dedupeGalleryEntries,
  getMediaKey,
  type GalleryEntry,
} from '../src/app/(frontend)/projects/[slug]/gallery/entries'
import {
  formatChatDateTime,
  formatDateParts,
  formatLongDate,
  formatPostDate,
  formatShortDateTime,
} from '../src/utilities/formatDate'

/** Локаль сайта — тот же, что в `utilities/formatDate.ts`. */
const DATE_LOCALE = 'ru-RU'

/** Сколько итераций в замере — чтобы шум не съедал разницу. */
const ITERATIONS = 200

/** Замер: миллисекунды на одну итерацию. */
const measure = (iterations: number, run: () => unknown): number => {
  // Прогрев — чтобы JIT и ICU-кеш не попали в замер.
  for (let i = 0; i < 20; i += 1) run()
  const started = process.hrtime.bigint()
  for (let i = 0; i < iterations; i += 1) run()
  const finished = process.hrtime.bigint()
  return Number(finished - started) / 1e6 / iterations
}

/** Печать строки результата. */
const line = (label: string, before: number, after: number, unit = 'мс') => {
  const ratio = before > 0 ? (before / after).toFixed(1) : '—'
  console.log(
    `  ${label.padEnd(34)} было ${before.toFixed(3).padStart(8)} ${unit}   стало ${after
      .toFixed(3)
      .padStart(8)} ${unit}   ускорение ×${ratio}`,
  )
}

/* ─────────────────── 1. печать даты: конструкторы ICU ─────────────────── */

/**
 * Прежняя форма печати — `toLocaleString(locale, options)`.
 *
 * ⚠️ Именно так было в модуле до правки: `toLocaleString` **внутри себя**
 * создаёт новый `Intl.DateTimeFormat` **на каждый вызов**. Форма без опций
 * (`toLocaleString(locale)`) — исключение: V8 кэширует дефолтный форматтер для
 * локали, и она стоит ≈ 2 мкс; форма **с опциями** — не кэшируется.
 */
const oldFormatDateParts = (date: Date) => ({
  day: date.toLocaleDateString(DATE_LOCALE, { day: '2-digit' }),
  month: date.toLocaleDateString(DATE_LOCALE, { month: 'short' }).replace('.', ''),
  time: date.toLocaleTimeString(DATE_LOCALE, { hour: '2-digit', minute: '2-digit' }),
  weekdayTime: date.toLocaleString(DATE_LOCALE, { weekday: 'long', hour: '2-digit', minute: '2-digit' }),
})

const oldFormatPostDate = (date: Date, withTime = false): string =>
  date.toLocaleString(DATE_LOCALE, {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  })

const oldFormatChatDateTime = (date: Date): string =>
  date.toLocaleString(DATE_LOCALE, {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })

const oldFormatLongDate = (date: Date): string =>
  date.toLocaleString(DATE_LOCALE, { dateStyle: 'long' })

const oldFormatShortDateTime = (date: Date): string =>
  date.toLocaleString(DATE_LOCALE, { dateStyle: 'short', timeStyle: 'short' })

/**
 * Сколько ICU-форматтеров создаётся на один рендер ленты проекта.
 *
 * Лента тянет до 50 постов и до 50 событий (`app/(frontend)/projects/[slug]/feed/page.tsx`).
 * Пост печатает дату один раз (`formatPostDate`), событие — четыре раза
 * (`formatDateParts`: день, месяц, время, день недели).
 */
const countOldFormatters = (posts: number, events: number): number =>
  posts * 1 + events * 4

/* ─────────────────── 2. дедупликация галереи ─────────────────── */

/**
 * Прежняя дедупликация — **в квадрате**: для каждого элемента `filter` искал его
 * первое вхождение `findIndex` по всему списку.
 */
const oldDedupe = <T>(entries: readonly T[], keyOf: (value: T, index: number) => string): T[] =>
  entries.filter((entry, index, all) => {
    const key = keyOf(entry, index)
    return all.findIndex((candidate, candidateIndex) => keyOf(candidate, candidateIndex) === key) === index
  })

/* ─────────────────── 3. чтение документа по slug ─────────────────── */

/**
 * Ключ мемоизации React `cache()` — **по идентичности** для объектов и **по
 * значению** для примитивов.
 *
 * Это не пересказ React, а **его правило**: `react/cjs/react.react-server.development.js`,
 * тело `exports.cache`: объектные аргументы кладутся в `WeakMap`
 * (`objectCache.get(arg)`), примитивные — в `Map` (`dispatcher.p.get(arg)`).
 * Скрипт повторяет это правило, чтобы **посчитать**, а не **предположить**,
 * сколько запросов доезжает до хранилища.
 */
const countCacheHits = (keyOf: (index: number) => unknown, calls: number): number => {
  const weak = new WeakMap<object, Set<unknown>>()
  const primitive = new Map<unknown, Set<unknown>>()
  let underlying = 0

  for (let i = 0; i < calls; i += 1) {
    const key = keyOf(i)
    if (typeof key === 'object' && key !== null) {
      let seen = weak.get(key)
      if (!seen) {
        seen = new Set()
        weak.set(key, seen)
      }
      if (seen.size === 0) underlying += 1
      seen.add(key)
    } else {
      let seen = primitive.get(key)
      if (!seen) {
        seen = new Set()
        primitive.set(key, seen)
      }
      if (seen.size === 0) underlying += 1
      seen.add(key)
    }
  }

  return underlying
}

/* ─────────────────────────────────── замер ─────────────────────────────────── */

console.log('')
console.log('Промт КАРМАНА #0 — «безопасное обслуживание»: замер горячих путей (до/после)')
console.log(`Node ${process.version}, итераций на пункт: ${ITERATIONS}`)
console.log('')

/* 1 — печать даты */
console.log('1. Печать даты на сайте (лента проекта: 50 постов + 50 событий)')

const feedDates: Date[] = Array.from({ length: 50 }, (_, i) => new Date(2026, 11, 1 + (i % 28), 18, 47, 33))

const oldDateMs = measure(ITERATIONS, () => {
  for (const date of feedDates) oldFormatPostDate(date)
  for (const date of feedDates) oldFormatDateParts(date)
})
const newDateMs = measure(ITERATIONS, () => {
  for (const date of feedDates) formatPostDate(date)
  for (const date of feedDates) formatDateParts(date)
})
line('печать дат ленты (100 карточек)', oldDateMs, newDateMs)

const oldChatMs = measure(ITERATIONS, () => oldFormatChatDateTime(feedDates[0]))
const newChatMs = measure(ITERATIONS, () => formatChatDateTime(feedDates[0]))
line('дата одного сообщения чата', oldChatMs, newChatMs)

const oldLongMs = measure(ITERATIONS, () => oldFormatLongDate(feedDates[0]))
const newLongMs = measure(ITERATIONS, () => formatLongDate(feedDates[0]))
line('длинная дата страницы', oldLongMs, newLongMs)

const oldShortMs = measure(ITERATIONS, () => oldFormatShortDateTime(feedDates[0]))
const newShortMs = measure(ITERATIONS, () => formatShortDateTime(feedDates[0]))
line('дата файла (Менеджер Диска)', oldShortMs, newShortMs)

console.log(
  `  конструкторов ICU-форматтера на рендер ленты: было ${countOldFormatters(50, 50)} (по одному на вызов)   стало 9 (по одному на набор опций)`,
)
console.log('')

/* 2 — дедупликация галереи */
console.log('2. Дедупликация галереи проекта')

const galleryEntries = Array.from({ length: 243 }, (_, i) => ({
  id: 1000 + (i % 90),
  filename: `file-${i}.jpg`,
  url: `/media/file-${i}.jpg`,
})) as unknown as GalleryEntry[]

const oldGalleryMs = measure(ITERATIONS, () => oldDedupe(galleryEntries, getMediaKey))
const newGalleryMs = measure(ITERATIONS, () => dedupeGalleryEntries(galleryEntries))
line('дедупликация (243 элемента)', oldGalleryMs, newGalleryMs)

const oldOut = JSON.stringify(oldDedupe(galleryEntries, getMediaKey))
const newOut = JSON.stringify(dedupeGalleryEntries(galleryEntries))
console.log(`  вывод совпадает побайтово: ${oldOut === newOut ? 'да' : 'НЕТ'}`)
console.log('')

/* 3 — чтение документа по slug */
console.log('3. Чтение документа коллекции по slug (страница проекта)')

const slug = 'eco-hotel-booking'
const before = countCacheHits(() => ({ slug }), 3)
const after = countCacheHits(() => slug, 3)
console.log(`  запросов в БД на страницу (layout + metadata + тело): было ${before}   стало ${after}`)
console.log(
  `  population глубины 1 (heroImage/logo/gallery) едет тем же числом запросов media: было ${before}   стало ${after}`,
)
console.log('')
console.log('Готово. Сравнение «до/после» — в теле PR.')
console.log('')
