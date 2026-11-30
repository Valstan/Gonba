import { makeGlobalRevalidateHook } from '@/utilities/revalidateHooks'

/**
 * Ревалидация кэша глобала «Шапка» — общее ядро в `utilities/revalidateHooks.ts`.
 * Поведение прежнее: при `context.disableRevalidate` не сбрасываем ничего.
 */
export const revalidateHeader = makeGlobalRevalidateHook('global_header', 'header')
