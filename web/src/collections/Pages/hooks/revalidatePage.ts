import type { Page } from '../../../payload-types'

import {
  makeCollectionAfterChangeHook,
  makeCollectionAfterDeleteHook,
  type CollectionRevalidateSpec,
} from '@/utilities/revalidateHooks'
import { SITEMAPS } from '@/utilities/sitemap'

/** Путь страницы. Домашняя страница живёт по `/`, остальные — по `/<slug>`. */
const pagePaths = (slug: string | null | undefined) => [slug === 'home' ? '/' : `/${slug}`]

/**
 * Ревалидация страниц — общее ядро в `utilities/revalidateHooks.ts`.
 *
 * Правило прежнее: опубликованная страница → сброс её пути и тега sitemap;
 * страница перестала быть опубликованной → сброс старого пути.
 */
const spec: CollectionRevalidateSpec<Page> = {
  label: 'page',
  collection: 'pages',
  paths: pagePaths,
  sitemapTag: SITEMAPS.pages.tag,
  oldPaths: ({ doc, previousDoc }) =>
    previousDoc?._status === 'published' && doc._status !== 'published'
      ? pagePaths(previousDoc.slug)
      : null,
  logOldPaths: true,
}

export const revalidatePage = makeCollectionAfterChangeHook<Page>(spec)
export const revalidateDelete = makeCollectionAfterDeleteHook<Page>(spec)
