import type { Project } from '../../../payload-types'

import {
  makeCollectionAfterChangeHook,
  makeCollectionAfterDeleteHook,
  type CollectionRevalidateSpec,
} from '@/utilities/revalidateHooks'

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
  paths: projectPaths,
  oldPaths: ({ doc, previousDoc }) =>
    previousDoc?.slug && previousDoc.slug !== doc.slug ? projectPaths(previousDoc.slug) : null,
  // В оригинале старый путь проекта сбрасывался молча (без записи в лог) — сохраняем.
  logOldPaths: false,
}

export const revalidateProject = makeCollectionAfterChangeHook<Project>(spec)
export const revalidateProjectDelete = makeCollectionAfterDeleteHook<Project>(spec)
