/**
 * Разбор сырой media-связи Payload — **одно место** на редакторы сайта.
 *
 * **Что было не так (промт КАРМАНА #1125).** Три помощника были написаны
 * **побайтово одинаково в двух файлах** — `PageEditor.client.tsx` и
 * `ProjectGalleryEditor.client.tsx`:
 *
 *   - `mediaIdOf` — достать id медиа-связи независимо от глубины (`id` или
 *     объект `{ id }`);
 *   - `previewFor` — собрать URL превью по этому id;
 *   - `captionOf` — привести подпись к строке.
 *
 * Копии уже разошлись в одном: `ProjectDetailEditor.client.tsx` собирал тот же
 * путь раздачи (`/api/media/file/{id}`) **третьим способом** — инлайном, минуя
 * и копию, и общий модуль путей (`utilities/mediaPath.ts`). То есть правило
 * «как выглядит ссылка на медиа» жило в трёх местах, и правка любого из них не
 * доезжала до остальных. Ровно тот класс, что закрыт в #1054 для копий
 * `page.client.tsx` («поставить тему шапки») и в #420 для разбора входа.
 *
 * **Поведение прежнее:** все три помощника возвращают ровно то же, что и
 * копии (форма строки, `null` для отсутствующей связи, пустая строка для
 * нестроковой подписи).
 *
 * Модуль намеренно без `server-only`, без React и без зависимостей: его берут
 * клиентские компоненты (`'use client'`) и его можно проверить тестом без
 * тестовой обвязки React (ровно как `components/Lenta/pickQueue.ts` в #1028).
 */
import { mediaProxyUrl } from '@/utilities/mediaPath'

/**
 * Сырая media-связь Payload: id числом или строкой, либо объект `{ id }`
 * (заполненная связь при `depth > 0`), либо ничего.
 */
export type RawMedia = number | string | { id?: number | string } | null | undefined

/**
 * Id медиа-связи независимо от глубины: `123` или `{ id: 123 }` → `123`.
 * `null`/`undefined`/объект без id → `null`.
 */
export const mediaIdOf = (value: RawMedia): number | string | null => {
  if (value == null) return null
  if (typeof value === 'object') return value.id ?? null
  return value
}

/**
 * URL превью по id — канонический путь раздачи media
 * (`Media.afterRead`: `doc.url = /api/media/file/{id}`).
 *
 * `null` — связи нет, превью показывать нечего.
 */
export const mediaPreviewUrl = (id: number | string | null): string | null =>
  id == null ? null : mediaProxyUrl(id)

/** Подпись элемента галереи — строка; всё, что не строка, → пустая строка. */
export const mediaCaptionOf = (value: unknown): string =>
  typeof value === 'string' ? value : ''
