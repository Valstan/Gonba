/**
 * Публикация VK-поста: «этот VK-пост уже на сайте?» и «не создать второй копии» —
 * **одно место на проект**.
 *
 * **Почему отдельный модуль.** Правило «по этому VK-посту уже есть пост на сайте»
 * писалось **дважды, руками**:
 *
 * | Путь | Где было |
 * |---|---|
 * | автосинк | `server/integrations/vk-auto-sync.ts` |
 * | ручная публикация из очереди | `app/api/vk-import/queue/[id]/publish/route.ts` |
 *
 * Обе копии одинаковы: грубый отбор кандидатов через `like` по общей подстроке
 * семейств slug'ов + якорный отбор `matchesVkSlugFamily`. Модуль
 * `server/integrations/vkSlug.ts` создан именно для того, чтобы «идентичность
 * VK-поста кодировалась ОДИН раз», — но **сам отбор уже опубликованного поста
 * в него не переехал** и остался в двух копиях. Две копии одного правила — это
 * два места, где оно может разойтись; и оно **уже разошлось не по смыслу, а по
 * последствиям** (см. «Гонка» ниже).
 *
 * **Гонка (настоящий дефект, найдено 05.12).** Оба пути публикации работают по
 * схеме «проверил → создал»:
 *
 * 1. отбор семейства slug'ов (`vk-<groupId>-<postId>`) — «есть ли уже такой пост»;
 * 2. `payload.create` поста.
 *
 * Между шагами 1 и 2 **другой** путь может опубликовать тот же VK-пост. Оба пути
 * исполняются **в одном процессе** (таймер автосинка в `payload.config.ts` и
 * `POST /api/vk-auto-sync/trigger` — внутри Next-сервера; ручная публикация —
 * маршрут того же сервера), то есть гонка реальна, а не теоретична.
 *
 * Последствия — два разных, и оба плохие:
 *
 * - **Проигрывает ручная публикация.** Автосинк создал пост со slug'ом
 *   `vk-<group>-<post>-<суффикс>`. Ручная публикация прошла проверку «уже
 *   опубликован» **до** этого, а цикл подбора свободного slug'а увидел занятый
 *   slug и добавил суффикс (`-2`). Итог — **второй пост того же VK-поста под
 *   другим URL**: ровно тот дубль, ради устранения которого и написан `vkSlug.ts`.
 * - **Проигрывает автосинк.** Ручная публикация создала пост с **тем же** slug'ом
 *   (заголовок из очереди и заголовок от классификатора совпадают). Автосинк
 *   создаёт пост с тем же slug'ом → нарушение уникальности (`posts.slug` —
 *   unique) → исключение → **весь прогон источника помечается ошибкой**, хотя
 *   пост на сайте уже есть.
 *
 * **Что здесь.** Три вещи, которых раньше не было:
 *
 * - `findPublishedVkPost` — отбор «уже опубликованного поста этого VK-поста»
 *   (одна копия вместо двух);
 * - `withVkPostLock` — сериализация публикации одного VK-поста **внутри
 *   процесса**: проверка и создание идут под одним замком, поэтому второй путь
 *   не может вклиниться между ними;
 * - `isUniqueViolation` — распознавание нарушения уникальности (Postgres
 *   `23505`), чтобы проигравший гонку уходил в штатную ветку «уже опубликован»,
 *   а не наружу как 500.
 *
 * **Граница блокировки.** Замок — **внутрипроцессный**: он сериализует пути,
 * живущие в одном Node-процессе (а это и есть наш случай — один сервер). Если
 * когда-нибудь появится второй экземпляр, замок перестанет быть достаточным, и
 * тогда правилом станет уникальный индекс на семейство slug'ов — но это
 * миграция схемы и работа с прод-данными, то есть решение владельца.
 */

import type { Payload } from 'payload'

import { matchesVkSlugFamily, vkSlugNeedle } from './vkSlug'

/** Пост этого VK-поста, уже опубликованный на сайте. */
export type PublishedVkPost = {
  /** id поста в БД. */
  id: number
  /** slug поста (может быть null — поле не отдано). */
  slug: string | null
}

/**
 * Ключ замка публикации одного VK-поста.
 *
 * **Одинаковый для обоих путей** (автосинк и ручная публикация) — в этом весь
 * смысл: иначе они блокировали бы разные ключи и гонка осталась бы.
 */
export const vkPostLockKey = (groupId: number, postId: number): string => `vk:${groupId}:${postId}`

/**
 * Уже опубликованный пост этого VK-поста — или `null`.
 *
 * Отбор — тот же, что был в обеих копиях: грубо по общей подстроке семейств
 * slug'ов (`like` = contains), точно — якорем `matchesVkSlugFamily` (чтобы
 * `vk-123-41` не совпал с `vk-123-417`).
 */
export async function findPublishedVkPost(
  payload: Payload,
  groupId: number,
  postId: number,
): Promise<PublishedVkPost | null> {
  const candidates = await payload.find({
    collection: 'posts' as never,
    overrideAccess: true,
    depth: 0,
    pagination: false,
    select: { slug: true, id: true } as never,
    where: { slug: { like: vkSlugNeedle(groupId, postId) } } as never,
  })

  const doc = candidates.docs.find((candidate) =>
    matchesVkSlugFamily((candidate as { slug?: string | null }).slug, groupId, postId),
  )
  if (!doc) return null

  const raw = doc as { id?: number | string; slug?: string | null }
  return { id: Number(raw.id), slug: raw.slug ?? null }
}

/**
 * Нарушение уникальности (Postgres `23505`) — то есть «slug уже занят».
 *
 * **Почему по цепочке `cause`, а не по классу.** Ошибка БД доходит до вызывающего
 * обёрнутой: драйвер (`pg`) → `DrizzleQueryError` → (возможно) Payload. Код
 * `23505` лежит в самой глубокой обёртке, поэтому цепочка `cause` обходится
 * целиком. Текст ошибки проверяется тоже — на случай, если драйвер отдаст
 * сообщение без кода.
 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const wrapper = current as { code?: unknown; message?: unknown; cause?: unknown }
    if (wrapper.code === '23505' || wrapper.code === 23505) return true
    if (
      typeof wrapper.message === 'string' &&
      /duplicate key value violates unique constraint/i.test(wrapper.message)
    ) {
      return true
    }
    current = wrapper.cause
  }
  return false
}

/** Очереди замков: ключ → «ворота», которые отпускаются, когда критическая секция кончилась. */
const locks = new Map<string, Promise<void>>()

/**
 * Сериализует критическую секцию по ключу — внутри процесса.
 *
 * **Зачем.** «Проверил → создал» без замка оставляет окно, в которое входит
 * второй путь публикации (см. шапку модуля). Замок делает эти два шага
 * неразделимыми для всех, кто берёт **тот же** ключ.
 *
 * **Что это НЕ.** Это не транзакция и не блокировка БД: он не защищает от другого
 * процесса (см. «Граница блокировки» в шапке) и не отменяет транзакцию. Он
 * сериализует участки кода **этого** процесса.
 */
export async function withVkPostLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  locks.set(key, gate)

  await previous
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === gate) locks.delete(key)
  }
}
