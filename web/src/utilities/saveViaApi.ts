/**
 * Одно правило сохранения для клиентских inline-редакторов.
 *
 * **Зачем модуль.** Правило «сохранить через API и показать оператору причину
 * отказа» было написано **семь раз** — по копии на редактор:
 *
 *   - `app/(frontend)/EditProjectDialog.tsx`          → `PATCH /api/projects/{id}`
 *   - `components/InlineEdit/PageEditor.client.tsx`   → `PATCH /api/pages/{id}`
 *   - `components/InlineEdit/PostEditor.client.tsx`   → `PATCH /api/posts/{id}`
 *   - `components/InlineEdit/ProjectDetailEditor.client.tsx` → `PATCH /api/projects/{id}`
 *   - `components/InlineEdit/ProjectGalleryEditor.client.tsx` → `PATCH /api/projects/{id}`
 *   - `Footer/FooterEditor.client.tsx`                 → `POST /api/globals/footer`
 *   - `Header/NavEditor.client.tsx`                    → `POST /api/globals/header`
 *
 * Копии были **побайтово одинаковы** — один и тот же `fetch` с теми же
 * заголовками, тот же разбор отказа и **та же строка сообщения**
 * `Не удалось сохранить (код): текст`. Семь мест, где правило может разойтись:
 * кто-то добавит заголовок, кто-то поменяет обрезку текста, кто-то забудет
 * `credentials` — и оператор на одном из экранов увидит ошибку, которой на
 * остальных нет.
 *
 * **Что здесь общего, а что остаётся на месте.**
 *
 *   - **Общее (этот модуль):** HTTP-контракт сохранения (метод, `credentials`,
 *     заголовок, тело) и форма сообщения об отказе.
 *   - **На месте (вызывающий):** URL, метод, содержимое тела и что делать
 *     после успеха (закрыть диалог, обновить страницу).
 *
 * **Поведение не меняется.** Запрос уходит ровно тем же способом, а строка
 * ошибки — **побайтово та же**: `Не удалось сохранить (${status}): ${текст}`,
 * где текст ответа обрезан до 200 символов. Если тело ответа прочитать не
 * удалось (`res.text()` бросил) — подставляется пустая строка, как и раньше.
 *
 * Модуль намеренно **без** `server-only`: он исполняется в браузере.
 */

/** Как длинный текст ответа обрезается в сообщении об отказе. */
const ERROR_TEXT_LIMIT = 200

export type SaveViaApiOptions = {
  /** Адрес маршрута (Payload REST или свой маршрут). */
  url: string
  /** Тело запроса — сериализуется как есть. */
  body: unknown
  /** Метод. `PATCH` — для документов, `POST` — для глобалов. */
  method?: 'PATCH' | 'POST'
}

/**
 * Сохранить через API. Бросает `Error` с прежним сообщением, если ответ не 2xx.
 */
export async function saveViaApi({ url, body, method = 'PATCH' }: SaveViaApiOptions): Promise<void> {
  const res = await fetch(url, {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  if (res.ok) return

  const txt = await res.text().catch(() => '')
  throw new Error(`Не удалось сохранить (${res.status}): ${txt.slice(0, ERROR_TEXT_LIMIT)}`)
}
