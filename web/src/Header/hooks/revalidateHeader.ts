import { globalCacheTag } from '@/utilities/cacheTags'
import { makeGlobalRevalidateHook } from '@/utilities/revalidateHooks'

/**
 * Ревалидация кэша глобала «Шапка» — общее ядро в `utilities/revalidateHooks.ts`.
 * Поведение прежнее: при `context.disableRevalidate` не сбрасываем ничего.
 *
 * **Тег берётся из общего модуля** (`utilities/cacheTags.ts`) — там же, откуда
 * его берёт производитель записи (`utilities/getGlobals.ts`). Раньше строка
 * `global_header` была написана руками здесь и там, и разъехаться им было
 * ничего не мешало: «кто кладёт запись» и «кто сбрасывает» остались бы
 * разными, и запись в кэше шапки жила бы до инвалидации по тегу — то есть
 * навсегда.
 */
export const revalidateHeader = makeGlobalRevalidateHook(globalCacheTag('header'), 'header')
