import { makeGlobalRevalidateHook } from '@/utilities/revalidateHooks'

/**
 * Ревалидация кэша глобала «Подвал» — общее ядро в `utilities/revalidateHooks.ts`.
 * Поведение прежнее: при `context.disableRevalidate` не сбрасываем ничего.
 */
export const revalidateFooter = makeGlobalRevalidateHook('global_footer', 'footer')
