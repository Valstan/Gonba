import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  GlobalAfterChangeHook,
  TypeWithID,
} from 'payload'

import { documentCacheTag, isRedirectTarget, REDIRECTS_CACHE_TAG } from './cacheTags'
import { safeRevalidatePath, safeRevalidateTag } from './safeRevalidate'

/**
 * Общие хуки ревалидации — одно место вместо пяти копий.
 *
 * **Что было.** Ревалидацию кэша описывали пять почти одинаковых файлов:
 * `Header/hooks/revalidateHeader.ts`, `Footer/hooks/revalidateFooter.ts`,
 * `collections/Posts/hooks/revalidatePost.ts`, `collections/Pages/hooks/revalidatePage.ts`,
 * `collections/Projects/hooks/revalidateProject.ts`. Логика «документ опубликован →
 * сбросить его путь (и тег sitemap); был опубликован и перестал → сбросить старый
 * путь; удалён → сбросить путь» повторялась в каждом, и расходилась между копиями:
 *
 *   - **Posts / Pages** — старый путь сбрасывается, когда документ **перестал быть
 *     опубликован** (иначе старая страница отдаётся из кэша вечно).
 *   - **Projects** — старый путь сбрасывается, когда **изменился slug**. Правило другое
 *     (у проекта две страницы, одна из них — force-static, см. комментарий в
 *     `collections/Projects/hooks/revalidateProject.ts`), и это расхождение было
 *     неявным: читалось как «ой, у проекта просто другой случай».
 *
 * Теперь общее ядро одно, а расхождение видно явно — в `oldPaths` каждой коллекции.
 * Поведение (какие пути и теги сбрасываются, когда, и что пишется в лог) сохранено
 * один в один.
 *
 * **Кроме путей, ядро держит и правила про кэш** (добавлены в прогоне по промту
 * КАРМАНА #907): «изменился документ ⇒ устарела его личная запись в кэше» и
 * «изменилась цель редиректа ⇒ устарел список редиректов». Оба правила общие,
 * а значит — живут здесь, а не в копиях хуков.
 *
 * Модуль без `server-only` и без node-зависимостей: его тянет `payload.config.ts`,
 * а тот граф исполняется вне Next-сборки (`payload generate:types`, tsx-скрипты).
 */

/** Документ, для которого считаются пути ревалидации. */
export type RevalidatableDoc = TypeWithID & {
  slug?: string | null
  _status?: string | null
}

/**
 * Хук ревалидации глобала (Header / Footer).
 *
 * @param tag   — тег кэша, который сбрасываем (`global_header` / `global_footer`).
 * @param label — как глобал называется в тексте лога (`header` / `footer`).
 */
export const makeGlobalRevalidateHook = (tag: string, label: string): GlobalAfterChangeHook => {
  return ({ doc, req: { payload, context } }) => {
    if (!context.disableRevalidate) {
      payload.logger.info(`Revalidating ${label}`)

      safeRevalidateTag(tag)
    }

    return doc
  }
}

export type CollectionRevalidateSpec<T extends RevalidatableDoc> = {
  /** Имя коллекции в тексте лога: «post» / «page» / «project». */
  label: string
  /**
   * Слаг коллекции в Payload (`posts` / `pages` / `projects`).
   *
   * Нужен ядру, чтобы знать, **чьи** записи в кэше устарели:
   *
   *   - личный тег документа — `${collection}_${id}` (`utilities/cacheTags.ts`);
   *   - список редиректов — целью редиректа может быть не всякая коллекция
   *     (список целей — там же, в `utilities/cacheTags.ts`).
   */
  collection: string
  /** Пути документа по slug (у проекта — два: сам проект и его галерея). */
  paths: (slug: string | null | undefined) => string[]
  /**
   * Тег sitemap-карты, если коллекция в неё входит.
   *
   * Тег берётся из общего списка карт (`utilities/sitemap.ts` → `SITEMAPS`),
   * чтобы маршрут карты и хук коллекции не могли разъехаться: у проектов
   * тег как раз и забыли, и карта замирала после первого запроса.
   */
  sitemapTag?: string
  /**
   * Старые пути, которые надо сбросить, или `null`, если сбрасывать нечего.
   *
   * Здесь и живёт намеренное расхождение копий: Posts/Pages сбрасывают старый путь
   * при снятии с публикации, Projects — при смене slug.
   */
  oldPaths: (args: { doc: T; previousDoc: T | undefined }) => string[] | null
  /**
   * Логировать старый путь. У Posts/Pages — да, у Projects — нет (в оригинале там
   * старый путь сбрасывался молча); флаг сохранён, чтобы поведение не «улучшилось
   * по пути».
   */
  logOldPaths?: boolean
}

/**
 * Хук «после изменения»: опубликованный документ → его путь; был опубликован → старый путь.
 *
 * **Плюс два правила про кэш, которые раньше нигде не были записаны:**
 *
 * 1. **Изменился документ ⇒ устарела его запись в кэше.** Кэш документа
 *    (`utilities/getDocument.ts`) помечен тегом `${collection}_${id}` и живёт до
 *    инвалидации по тегу. Сбрасывал его **никто** — то есть запись переживала
 *    изменение документа (устаревший slug, устаревшее содержимое).
 * 2. **Изменилась цель редиректа ⇒ устарел список редиректов.** Список редиректов
 *    в кэше хранит **заполненную** связь (`depth: 1`) — то есть снимок цели.
 *    Сбрасывал его только сам редирект (хук коллекции `redirects`), поэтому
 *    переименование страницы оставляло редирект на старом адресе — и посетитель
 *    уходил в 404. Правило общее («список редиректов — это снимок целей»), а
 *    список целей живёт в `utilities/cacheTags.ts`.
 *
 * Оба правила — про **публичную** правду, поэтому срабатывают, когда документ
 * виден публике (или был виден). Черновик, который никогда не был опубликован,
 * публичную часть сайта не меняет — ровно как и карта сайта (она перечисляет
 * только опубликованные). Плюс это не даёт автосохранению черновиков (у
 * страниц интервал 100 мс) сбрасывать кэш на каждом нажатии клавиши.
 */
export const makeCollectionAfterChangeHook = <T extends RevalidatableDoc>(
  spec: CollectionRevalidateSpec<T>,
): CollectionAfterChangeHook<T> => {
  return ({ doc, previousDoc, req: { payload, context } }) => {
    if (!context.disableRevalidate) {
      if (doc._status === 'published') {
        for (const path of spec.paths(doc.slug)) {
          payload.logger.info(`Revalidating ${spec.label} at path: ${path}`)
          safeRevalidatePath(path)
        }
        if (spec.sitemapTag) safeRevalidateTag(spec.sitemapTag)
      }

      const oldPaths = spec.oldPaths({ doc, previousDoc })
      if (oldPaths && oldPaths.length > 0) {
        for (const path of oldPaths) {
          if (spec.logOldPaths) {
            payload.logger.info(`Revalidating old ${spec.label} at path: ${path}`)
          }
          safeRevalidatePath(path)
        }
        if (spec.sitemapTag) safeRevalidateTag(spec.sitemapTag)
      }

      /**
       * Документ ВЫШЕЛ из опубликованных → набор опубликованных документов
       * изменился, а значит изменилась и карта сайта (она перечисляет только
       * опубликованные).
       *
       * У Posts/Pages это уже покрыто `oldPaths` (снятие с публикации даёт
       * старый путь). У Projects — нет: там `oldPaths` только про смену slug,
       * и проект, снятый с публикации, оставался в карте навсегда (запись в
       * кэше карты живёт до сброса тега). Правило вынесено сюда, потому что
       * оно общее: карта — это множество опубликованных документов, и уход
       * документа из множества меняет карту при любом правиле `oldPaths`.
       */
      const leftPublished =
        previousDoc?._status === 'published' && doc._status !== 'published'
      if (leftPublished && spec.sitemapTag) {
        safeRevalidateTag(spec.sitemapTag)
      }

      // Публичная правда изменилась? Тогда устарели и кэш документа, и список
      // редиректов (снимок целей).
      //
      // «Виден публике (или был)» — тот же признак, по которому карта сайта
      // перечисляет только опубликованные документы: черновик, который никогда
      // не был опубликован, публичную часть сайта не меняет.
      const publiclyVisible =
        doc._status === 'published' || previousDoc?._status === 'published'

      if (publiclyVisible) {
        // Изменился документ ⇒ его личная запись в кэше устарела.
        if (doc?.id !== undefined && doc?.id !== null) {
          safeRevalidateTag(documentCacheTag(spec.collection, doc.id))
        }

        // Изменилась цель редиректа ⇒ список редиректов (снимок целей) устарел.
        if (isRedirectTarget(spec.collection)) {
          safeRevalidateTag(REDIRECTS_CACHE_TAG)
        }
      }
    }

    return doc
  }
}

/**
 * Хук «после удаления»: пути удалённого документа + тег sitemap (если есть).
 *
 * Плюс те же два правила про кэш, что и в `afterChange`: удалённый документ —
 * тоже изменение, поэтому его личный тег кэша и список редиректов устарели.
 * Для редиректов это особенно важно: удалённая цель ⇒ редирект ведёт в никуда.
 */
export const makeCollectionAfterDeleteHook = <T extends RevalidatableDoc>(
  spec: CollectionRevalidateSpec<T>,
): CollectionAfterDeleteHook<T> => {
  return ({ doc, req: { context } }) => {
    if (!context.disableRevalidate) {
      for (const path of spec.paths(doc?.slug)) {
        safeRevalidatePath(path)
      }
      if (spec.sitemapTag) safeRevalidateTag(spec.sitemapTag)

      // Удаление — однозначное изменение: документа больше нет. Проверять
      // «был ли он виден публике» здесь не нужно (удаление редко, а лишняя
      // инвалидация безвредна), зато не нужно доверять `_status` удалённого
      // документа — важно лишь, что кэш документа и список редиректов устарели.
      if (doc?.id !== undefined && doc?.id !== null) {
        safeRevalidateTag(documentCacheTag(spec.collection, doc.id))
      }

      if (isRedirectTarget(spec.collection)) {
        safeRevalidateTag(REDIRECTS_CACHE_TAG)
      }
    }

    return doc
  }
}
