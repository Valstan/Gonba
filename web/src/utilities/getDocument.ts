import type { Config } from 'src/payload-types'

import configPromise from '@payload-config'
import { getPayload } from 'payload'
import { unstable_cache } from 'next/cache'

import { documentCacheTag } from './cacheTags'

type Collection = keyof Config['collections']

async function getDocumentByID(collection: Collection, id: string, depth = 0) {
  const payload = await getPayload({ config: configPromise })

  return payload.findByID({
    collection,
    id,
    depth,
    disableErrors: true,
  })
}

/**
 * Returns a unstable_cache function mapped with the cache tag for the document id
 *
 * **Тег — из общего модуля** (`utilities/cacheTags.ts`), и сбрасывает его **общее
 * ядро хуков** (`utilities/revalidateHooks.ts`): документ изменился ⇒ его запись
 * в кэше по этому тегу устарела. Раньше тег `${collection}_${id}` был написан
 * здесь строкой, и **не сбрасывал его никто** — то есть запись жила год
 * (кэш без `revalidate` живёт до инвалидации по тегу) и хранила устаревший
 * документ.
 */
export const getCachedDocumentByID = (collection: Collection, id: string) =>
  unstable_cache(async () => getDocumentByID(collection, id), ['id', collection, id], {
    tags: [documentCacheTag(collection, id)],
  })
