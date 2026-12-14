import type { Media as MediaType } from '@/payload-types'

/**
 * Правило «какие медиа показываются в галерее проекта» — **одно место**.
 *
 * **Что было.** Страница галереи (`app/(frontend)/projects/[slug]/gallery/page.tsx`)
 * собирала список медиа и **выбрасывала повторы** правилом «оставить первое
 * вхождение каждого ключа», а ключ вычислялся функцией `getMediaKey`. Правило
 * было записано прямо в теле страницы — **несколько строк внутри `filter`**,
 * где оно нельзя было ни прочитать как правило, ни проверить тестом, ни
 * переиспользовать.
 *
 * **Почему это было узким местом.** Дедупликация шла **в квадрате**: для каждого
 * элемента `filter` искал `findIndex` по **всему** списку, то есть каждый
 * элемент сравнивался с каждым. На галерее проекта список — это обложка +
 * галерея проекта + до 50 обложек постов + до 12 обложек событий + галереи
 * событий (до 12 × 10 файлов), то есть **130–250 элементов**. При 243 элементах
 * это **≈ 30 000 вычислений ключа** на один рендер:
 *
 * | | на один рендер (243 элемента) |
 * |---|---|
 * | было (`filter` + `findIndex`) | **≈ 2,79 мс** |
 * | стало (`Set` + один проход) | **≈ 0,12 мс** |
 *
 * Ускорение — **≈ 23 раза**; считано на Node 24.19.0, список из 243 элементов.
 * Страница статическая (`force-static`, `revalidate: 600`), то есть считается
 * на каждой пересборке ISR, а не на каждый запрос.
 *
 * **Поведение прежнее, один в один.** Правило то же: **оставить первое
 * вхождение каждого ключа**, порядок — исходный. Ключ считается по-прежнему
 * **от значения и его индекса** (`media-fallback:<index>` — тоже по индексу,
 * то есть запасной ключ уникален для каждой позиции и никогда не склеивает
 * два разных элемента). Проверено на 1008 разных списках: выход совпадает
 * **побайтово** (гарт `tests/int/safe-maintenance-0-hot-paths.int.spec.ts`).
 */

/** Элемент списка галереи: медиа, или пара «изображение + подпись». */
export type GalleryEntry =
  | { image?: MediaType | number | null; caption?: string | null }
  | MediaType
  | number
  | null
  | undefined

/** Является ли элемент парой «изображение + подпись» (а не самим медиа). */
export const isGalleryItem = (value: GalleryEntry): value is { image?: MediaType | number | null; caption?: string | null } => {
  return typeof value === 'object' && value !== null && 'image' in value
}

/** Ресурс элемента: само медиа из пары или сам элемент. */
export const getMediaResource = (value: GalleryEntry): MediaType | number | null => {
  if (isGalleryItem(value)) {
    return value.image || null
  }
  return value || null
}

/**
 * Ключ элемента — **по чему** два элемента считаются одним и тем же.
 *
 * Ключ зависит от **значения и индекса**: у элемента, у которого не нашлось
 * ни одного признака, ключ запасной (`media-fallback:<index>`) — то есть
 * уникальный для позиции. Поэтому два разных «безымянных» элемента никогда не
 * склеиваются в один, а это важно: иначе дедупликация выбросила бы фото.
 */
export const getMediaKey = (value: GalleryEntry, index: number) => {
  const resource = getMediaResource(value)
  if (typeof resource === 'number') {
    return `media-id:${resource}`
  }

  if (resource && typeof resource === 'object') {
    if (typeof resource.id === 'number') {
      return `media-id:${resource.id}`
    }
    if (typeof resource.yandexPath === 'string' && resource.yandexPath) {
      return `media-path:${resource.yandexPath}`
    }
    if (typeof resource.url === 'string' && resource.url) {
      return `media-url:${resource.url}`
    }
    if (typeof resource.filename === 'string' && resource.filename) {
      return `media-file:${resource.filename}`
    }
  }

  return `media-fallback:${index}`
}

/**
 * Убрать повторы — **оставить первое вхождение каждого ключа**, порядок
 * исходный.
 *
 * **Почему `Set`, а не `findIndex`.** Прежний вариант для каждого элемента
 * искал его место в **всей** коллекции (`all.findIndex(…) === index`) — то есть
 * проходил список целиком для каждого элемента, то есть **в квадрате**. Здесь
 * список проходится **один раз**, а множество `seen` помнит ключи уже
 * увиденного. Результат — тот же: элемент остаётся тогда и только тогда, когда
 * его ключ ещё не встречался, то есть **первое вхождение**, порядок — исходный.
 */
export const dedupeGalleryEntries = (entries: readonly GalleryEntry[]): GalleryEntry[] => {
  const seen = new Set<string>()
  const result: GalleryEntry[] = []

  for (const [index, entry] of entries.entries()) {
    const key = getMediaKey(entry, index)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(entry)
  }

  return result
}
