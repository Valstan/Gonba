/**
 * Слияние сообщений чата — **чистая функция**, без React.
 *
 * **Что было не так (промт КАРМАНА #1125).** Опрос новых сообщений в
 * `ChatBoard.client.tsx` вставлял слияние прямо в апдейтер состояния:
 *
 * ```ts
 * setMessages((prev) => {
 *   // ... слияние ...
 *   setNewIds(...)                       // <- побочный эффект в редьюсере
 *   setTimeout(() => setNewIds(...), 3000) // <- и таймер, который никто не снимал
 *   return merged
 * })
 * ```
 *
 * Апдейтер-функция React обязана быть **чистой**: React может вызвать её
 * дважды (StrictMode, dev-режим), и побочные эффекты внутри неё тогда
 * выполняются дважды. То есть таймер подсветки ставился дважды, а `setNewIds`
 * вызывался из render-фазы. И таймер **никогда не снимался** — уход со
 * страницы в течение трёх секунд оставлял его бить в состояние уже
 * размонтированного компонента.
 *
 * **Что стало.** Слияние вынесено в чистую функцию: её результат — и список
 * сообщений, и список id «новых» (тех, что видны впервые). Компонент считает
 * их **до** обновления состояния, поэтому апдейтер остаётся чистым, а таймеры
 * подсветки снимаются при размонтировании.
 *
 * **Поведение прежнее:** сообщения добавляются в том же порядке, дубли по id
 * не добавляются, подсветка «нового» снимается через 3 секунды.
 */
export type ChatMessage = {
  id: number
  authorName: string
  body: string
  createdAt: string
}

/**
 * Добавить новые сообщения к имеющимся.
 *
 * `arrivedIds` — id тех сообщений, которых раньше не было в списке (по ним
 * рисуется подсветка «новое»). Сообщения с уже известным id пропускаются, то
 * есть повторный ответ опроса не дублирует список.
 */
export const mergeMessages = (
  prev: readonly ChatMessage[],
  incoming: readonly ChatMessage[],
): { merged: ChatMessage[]; arrivedIds: number[] } => {
  const seen = new Set(prev.map((message) => message.id))
  const merged: ChatMessage[] = [...prev]
  const arrivedIds: number[] = []

  for (const message of incoming) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    merged.push(message)
    arrivedIds.push(message.id)
  }

  return { merged, arrivedIds }
}
