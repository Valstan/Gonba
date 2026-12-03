import type { Prepared } from './ugcClient'

/**
 * Очередь выбранных файлов «Народной ленты» — **правило в одном месте**.
 *
 * **Зачем отдельный модуль.** Правило «сколько файлов влезает в пост» и «когда
 * отзывается preview-URL» жило прямо в компоненте `LentaUpload.tsx`, и оно
 * было **сломано в двух местах сразу**:
 *
 *   1. **Утечка blob-URL.** Файл доходил до `URL.createObjectURL(p.blob)`, а
 *      потом проверка «влез ли файл» делалась **внутри апдейтера состояния**
 *      (`setFiles((prev) => prev.length >= CLIENT_MAX_FILES ? prev : [...])`).
 *      Если очередь уже была полна, файл **выбрасывался**, а его object-URL
 *      **оставался жить** — до закрытия вкладки. То есть отклонённый файл
 *      продолжал держать blob в памяти вкладки, хотя в очереди его не было.
 *   2. **Молчаливый выброс.** Пользователю про переполнение не говорили:
 *      `errCode('too_many')` ставился по **снимку** `files.length` из замыкания
 *      рендера, а не по фактической очереди. Два параллельных вызова
 *      `addFiles()` (камера + выбор из галереи) считали «место» по одному
 *      снимку — и файл, который реально не влез, исчезал без единого слова.
 *
 * **Что здесь.** Очередь — это обычный список, а не React-состояние: мутаций
 * нет, всё возвращается новым списком. Правило «влезает / не влезает» и
 * создание preview-URL живут **вместе и в правильном порядке**: сначала
 * проверка вместимости, и **только потом** создаётся URL. Отклонённый файл
 * не создаёт URL вовсе — отзывать нечего, течь нечему.
 *
 * **Побочный выигрыш — одна правда вместо трёх.** Раньше «сколько влезает» было
 * написано в трёх местах одного файла: `room` в `addFiles()`, `prev.length >=
 * CLIENT_MAX_FILES` в апдейтере и `files.length >= CLIENT_MAX_FILES` в
 * `atLimit`. Расхождение между ними и было источником дефекта.
 *
 * **Модуль намеренно без React и без `server-only`** — это чистые правила
 * очереди, их можно проверить тестом без браузера и без обвязки компонентов.
 * Браузерный API object-URL **внедряется** (`PickUrlApi`), поэтому тест видит
 * каждый вызов `createObjectURL`/`revokeObjectURL` — то есть может доказать,
 * что отклонённый файл URL не создаёт, а снятый — отзывает ровно один раз.
 */

/** Один выбранный файл в очереди поста (превью-blob URL живёт до отправки/сброса). */
export type Picked = {
  id: string
  prepared: Prepared
  previewUrl: string
}

/** Очередь файлов поста. Обычный список: мутаций нет, меняется новым списком. */
export type PickQueue = Picked[]

/**
 * API браузера для object-URL — внедряется, чтобы правило очереди можно было
 * проверить тестом (в jsdom `URL.createObjectURL` не реализован).
 */
export type PickUrlApi = {
  createObjectURL: (blob: Blob) => string
  revokeObjectURL: (url: string) => void
}

/** Браузерный API по умолчанию. */
export const browserPickUrls: PickUrlApi = {
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
}

/**
 * Сколько ещё файлов влезет в очередь. Никогда не отрицательное — очередь
 * не может быть «переполнена», она просто перестаёт принимать.
 */
export const queueRoom = (queue: PickQueue, max: number): number => Math.max(0, max - queue.length)

/**
 * Впустить подготовленный файл в очередь.
 *
 * **Порядок важен:** сначала проверка вместимости, и только потом создаётся
 * preview-URL. Поэтому отклонённый файл не оставляет за собой blob-URL —
 * именно этим был плох прежний порядок (создать URL, потом решить, что файл
 * не влез, и забыть отозвать).
 *
 * @returns новая очередь; `accepted` — влез файл или нет; `previewUrl` —
 *   созданный URL (у отклонённого файла — `null`, ничего создавать не нужно).
 */
export const admitPick = (
  queue: PickQueue,
  prepared: Prepared,
  id: string,
  max: number,
  urls: PickUrlApi = browserPickUrls,
): { queue: PickQueue; accepted: boolean; previewUrl: string | null } => {
  if (queue.length >= max) return { queue, accepted: false, previewUrl: null }

  const previewUrl = urls.createObjectURL(prepared.blob)
  return { queue: [...queue, { id, prepared, previewUrl }], accepted: true, previewUrl }
}

/**
 * Убрать файл из очереди по id.
 *
 * @returns новая очередь и снятый файл (`removed`), если он был. URL снятого
 *   файла отзывает вызывающий — через `releasePicks`.
 */
export const removePick = (
  queue: PickQueue,
  id: string,
): { queue: PickQueue; removed: Picked | null } => {
  const removed = queue.find((pick) => pick.id === id) ?? null
  if (!removed) return { queue, removed: null }
  return { queue: queue.filter((pick) => pick.id !== id), removed }
}

/**
 * Отозвать preview-URL у всех перечисленных файлов.
 *
 * Вызывается в трёх местах: файл убран из очереди, очередь очищена (сброс
 * формы), компонент размонтирован (уход со страницы с открытой формой).
 * Раньше третий случай не был покрыт вообще — object-URL доживал до закрытия
 * вкладки.
 */
export const releasePicks = (
  picks: readonly Picked[],
  urls: PickUrlApi = browserPickUrls,
): void => {
  for (const pick of picks) urls.revokeObjectURL(pick.previewUrl)
}
