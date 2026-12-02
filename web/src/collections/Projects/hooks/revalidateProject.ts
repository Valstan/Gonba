import type { Project } from '../../../payload-types'

import {
  makeCollectionAfterChangeHook,
  makeCollectionAfterDeleteHook,
  type CollectionRevalidateSpec,
} from '@/utilities/revalidateHooks'
import { SITEMAPS } from '@/utilities/sitemap'

// Путь проекта и его галереи. Эта страница — force-static + revalidate=600
// (см. ниже), поэтому для неё revalidate — почти no-op; ключевой адресат —
// /gallery, она force-static + revalidate=600 и без явного revalidate не обновится
// до 10 мин.
const projectPaths = (slug?: string | null): string[] => {
  if (!slug) return []
  const base = `/projects/${slug}`
  return [base, `${base}/gallery`]
}

/**
 * Ревалидация проектов — общее ядро в `utilities/revalidateHooks.ts`.
 *
 * **Правило здесь намеренно другое, чем у Posts/Pages:** старый путь сбрасывается
 * при **смене slug**, а не при снятии с публикации. Расхождение было неявным
 * (читалось как «у проекта просто другой случай») — теперь оно видно в `oldPaths`.
 * Поведение сохранено один в один.
 */
const spec: CollectionRevalidateSpec<Project> = {
  label: 'project',
  collection: 'projects',
  paths: projectPaths,
  /**
   * Тег карты проектов.
   *
   * **Почему он появился только сейчас.** Карта проектов (`/projects-sitemap.xml`)
   * кэшируется с тегом `projects-sitemap`, и до сих пор **никто его не
   * сбрасывал**: у записей и страниц тег был, у проектов — нет. Запись в кэше
   * без `revalidate` живёт до инвалидации по тегу, поэтому карта замирала
   * после первого запроса: новый проект в неё не попадал (поисковик о нём не
   * узнавал), а удалённый или снятый с публикации — оставался в карте навсегда.
   * Тег теперь тот же, что и в маршруте карты (`SITEMAPS.projects.tag`), и
   * общий для всех карт.
   */
  sitemapTag: SITEMAPS.projects.tag,
  oldPaths: ({ doc, previousDoc }) =>
    previousDoc?.slug && previousDoc.slug !== doc.slug ? projectPaths(previousDoc.slug) : null,
  // В оригинале старый путь проекта сбрасывался молча (без записи в лог) — сохраняем.
  logOldPaths: false,
}

export const revalidateProject = makeCollectionAfterChangeHook<Project>(spec)
export const revalidateProjectDelete = makeCollectionAfterDeleteHook<Project>(spec)
