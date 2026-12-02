import type { CollectionAfterChangeHook, CollectionAfterDeleteHook } from 'payload'

import { REDIRECTS_CACHE_TAG } from '@/utilities/cacheTags'
import { safeRevalidateTag } from '@/utilities/safeRevalidate'

/**
 * Ревалидация кэша списка редиректов — коллекция `redirects` (плагин
 * `@payloadcms/plugin-redirects`).
 *
 * **Что было.** Тег кэша `redirects` был написан здесь строкой, а хук подключён
 * был **только** как `afterChange`. Отсюда два следствия:
 *
 *   1. список редиректов в кэше — это **снимок** (связь `to.reference` приходит
 *      заполненной, `depth: 1`), поэтому он устаревает не только когда меняют
 *      сам редирект, но и когда меняют его цель — а это правило живёт в общем
 *      ядре хуков (`utilities/revalidateHooks.ts`);
 *   2. **удалённый редирект продолжал работать**: удаление не сбрасывало кэш, и
 *      запись жила до инвалидации (кэш без `revalidate` — год). То есть адрес,
 *      который персонал удалил, ещё год редиректил посетителей.
 *
 * Тег — из общего модуля (`utilities/cacheTags.ts`), чтобы «кто кладёт» и «кто
 * сбрасывает» не разъехались.
 */
export const revalidateRedirects: CollectionAfterChangeHook = ({ doc, req: { payload } }) => {
  payload.logger.info(`Revalidating redirects`)

  safeRevalidateTag(REDIRECTS_CACHE_TAG)

  return doc
}

/**
 * То же для **удаления** редиректа.
 *
 * Отдельный хук, а не переиспользование `afterChange`: у него другой набор
 * аргументов (`CollectionAfterDeleteHook`), и в общем ядре хуков удаление
 * разбирается отдельно от изменения — так же, как сброс старого пути у
 * документа.
 */
export const revalidateRedirectsDelete: CollectionAfterDeleteHook = ({ doc, req: { payload } }) => {
  payload.logger.info(`Revalidating redirects`)

  safeRevalidateTag(REDIRECTS_CACHE_TAG)

  return doc
}
