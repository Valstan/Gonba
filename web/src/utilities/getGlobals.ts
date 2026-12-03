import type { Config } from 'src/payload-types'

import configPromise from '@payload-config'
import { getPayload } from 'payload'
import { unstable_cache } from 'next/cache'

import { globalCacheTag } from './cacheTags'

type Global = keyof Config['globals']

async function getGlobal(slug: Global, depth = 0) {
  const payload = await getPayload({ config: configPromise })

  const global = await payload.findGlobal({
    slug,
    depth,
  })

  return global
}

/**
 * Returns a unstable_cache function mapped with the cache tag for the slug
 *
 * **Глубина входит в ключ кэша.** Ключ `unstable_cache` считается как
 * `cb.toString() + keyParts` — то есть исходник замыкания, а НЕ захваченные им
 * значения. Замыкание `async () => getGlobal(slug, depth)` у всех вызовов
 * одинаковое, поэтому `getCachedGlobal('header', 0)` и `getCachedGlobal('header', 1)`
 * попадали в ОДНУ запись кэша: кто первый отрендерил, тот и отдал данные со своей
 * глубиной. Соседний модуль `getDocument.ts` строит ключ иначе (`['slug', collection,
 * slug]`) — здесь сделано так же.
 *
 * **Тег — из общего модуля** (`utilities/cacheTags.ts`), как и тег документа:
 * и «кто кладёт запись» (здесь), и «кто сбрасывает» (хуки `Header`/`Footer`)
 * берут одну и ту же строку. Раньше тег был написан руками в трёх местах, и
 * ничто не мешало производителю и сбрасывателю разъехаться — а запись в кэше
 * шапки/подвала живёт до инвалидации по тегу, то есть в таком случае навсегда.
 */
export const getCachedGlobal = (slug: Global, depth = 0) =>
  unstable_cache(async () => getGlobal(slug, depth), ['global', slug, String(depth)], {
    tags: [globalCacheTag(slug)],
  })
