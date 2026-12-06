/**
 * Галерея проекта — **чистое правило** «добавить фото, не потеряв остальное».
 *
 * **Почему отдельный модуль.** Правило «добавить фото поста VK в галерею
 * проекта» живёт в `server/integrations/vk-auto-sync.ts` — файле на 1200 строк,
 * который тянет шлюз VK, классификатор и публикацию. Само правило при этом
 * **чистое**: список строк на входе, список строк на выходе. Оно проверяется
 * тестом без БД и без сети — а для этого оно должно быть отделено от всего
 * остального (ровно тот приём, что в `utilities/pickQueue.ts` и
 * `utilities/usageCheck.ts`).
 *
 * **Что было сломано (промт КАРМАНА #1387).** Массив галереи пересобирался
 * заново: `current.map((g) => ({ image: … }))` — то есть каждая **существующая**
 * строка приходила в обновлении **только с картинкой**. Всё остальное её
 * содержимое — в первую очередь `caption` (подпись фото, которую оператор пишет
 * руками в админке и прямо на сайте, в `ProjectGalleryEditor` /
 * `ProjectDetailEditor`) — **терялось**.
 *
 * Механика: `payload.update` с массивом **заменяет** массив целиком, поэтому
 * в обновление уходит ровно то, что мы собрали. Собрали мы `{ image }` —
 * значит, подписи в базе и на странице проекта стали пустыми. Происходило
 * это **тихо**: без ошибки и без записи в журнал, при каждом автоимпорте
 * поста VK с фотографиями (таймер `gonba-vk-auto-sync.timer`), то есть
 * регулярно и на любом проекте с подписями.
 *
 * **Правильный образец — рядом, в том же проекте:** операторский путь
 * (`components/InlineEdit/ProjectGalleryEditor.client.tsx`) сохраняет строку
 * целиком — «Сохраняем исходный объект строки (включая её id), переопределяя
 * только upload-поле и подпись». Здесь сделано то же самое: строка
 * переносится **вся** (`{ ...row }`), меняется только `image`.
 */

/** Строка галереи проекта — та, что лежит в `projects.gallery[]`. */
export type ProjectGalleryRow = {
  /** id строки массива (Payload даёт его каждой строке). */
  id?: number | string
  /** media-связь: id медиа (при `depth: 0`) или объект с `id`. */
  image?: number | string | { id?: number | string } | null
  /** Подпись фото — её пишет оператор, в том числе на сайте. */
  caption?: string | null
  [key: string]: unknown
}

/** media-id строки галереи — числом, из любой формы хранения связи. */
export const galleryMediaId = (row: ProjectGalleryRow): number => {
  const raw = row.image
  const value = raw && typeof raw === 'object' ? raw.id : raw
  return Number(value)
}

/**
 * Новая галерея: текущие строки **целиком** + новые фото в конце.
 *
 * **Что не меняется:** порядок галереи, дедуп по media-id («добавляем только
 * то, чего ещё нет»), сам состав новых строк.
 *
 * **Что меняется (и почему это правка, а не рефакторинг):** существующие строки
 * больше не переписываются до `{ image }` — переносится вся строка, вместе с
 * `caption` и `id`. Раньше подписи всех прежних фото исчезали при каждом
 * автоимпорте поста VK с фотографиями.
 */
export function buildGalleryWithPhotos(
  current: ProjectGalleryRow[],
  mediaIds: number[],
): { gallery: ProjectGalleryRow[]; added: number[] } {
  const existingIds = new Set(current.map(galleryMediaId))
  const added = mediaIds.filter((id) => !existingIds.has(id))
  if (added.length === 0) return { gallery: current, added }

  const gallery: ProjectGalleryRow[] = [
    ...current.map((row) => ({
      ...row,
      image: row.image && typeof row.image === 'object' ? row.image.id : row.image,
    })),
    ...added.map((id) => ({ image: id })),
  ]

  return { gallery, added }
}
