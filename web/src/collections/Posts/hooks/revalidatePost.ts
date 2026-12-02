import type { Post } from '../../../payload-types'

import {
  makeCollectionAfterChangeHook,
  makeCollectionAfterDeleteHook,
  type CollectionRevalidateSpec,
} from '@/utilities/revalidateHooks'
import { SITEMAPS } from '@/utilities/sitemap'

/**
 * Ревалидация записей — общее ядро в `utilities/revalidateHooks.ts`.
 *
 * Правило прежнее: опубликованная запись → сброс её пути и тега sitemap;
 * запись перестала быть опубликованной → сброс старого пути (иначе страница
 * остаётся в кэше навсегда).
 */
const spec: CollectionRevalidateSpec<Post> = {
  label: 'post',
  collection: 'posts',
  paths: (slug) => [`/posts/${slug}`],
  sitemapTag: SITEMAPS.posts.tag,
  oldPaths: ({ doc, previousDoc }) =>
    previousDoc?._status === 'published' && doc._status !== 'published'
      ? [`/posts/${previousDoc.slug}`]
      : null,
  logOldPaths: true,
}

export const revalidatePost = makeCollectionAfterChangeHook<Post>(spec)
export const revalidateDelete = makeCollectionAfterDeleteHook<Post>(spec)
