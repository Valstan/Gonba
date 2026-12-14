import type { CollectionSlug } from 'payload'

import { draftMode } from 'next/headers'
import { cache } from 'react'

import configPromise from '@payload-config'
import { getPayload } from 'payload'

import { withRetry } from '@/utilities/withRetry'

/**
 * Правила чтения документа коллекции на странице-карточке — **одно место на проекте**.
 *
 * **Что было.** Правило «найти документ коллекции по slug» было написано **шесть
 * раз** — по копии в каждой странице-карточке:
 *
 * | Где | Коллекция | Черновик | Глубина/выборка |
 * |---|---|---|---|
 * | `app/(frontend)/[slug]/page.tsx` | `pages` | по `draftMode()` | дефолт |
 * | `app/(frontend)/posts/[slug]/page.tsx` | `posts` | по `draftMode()` | дефолт |
 * | `app/(frontend)/events/[slug]/page.tsx` | `events` | по `draftMode()` | дефолт |
 * | `app/(frontend)/services/[slug]/page.tsx` | `services` | **всегда `false`** | дефолт |
 * | `app/(frontend)/shop/[slug]/page.tsx` | `products` | **всегда `false`** | дефолт |
 * | `app/(frontend)/projects/queries.ts` | `projects` | по `draftMode()` | `depth: 1` + `select` |
 *
 * Копии **уже разошлись** — и это отдельная находка, а не косметика:
 *
 *   - `services` и `products` **не читают** `draftMode()` вовсе: черновик там
 *     недостижим, даже когда режим предпросмотра включён. Для `products` это
 *     верно (черновиков у коллекции нет вовсе), а для `services` черновики в
 *     коллекции **есть** (`versions.drafts: true`) — то есть копия молча
 *     игнорирует то, что коллекция умеет;
 *   - `projects` вдобавок читает документ с `depth: 1` и явным `select`,
 *     остальные четыре — документ целиком, дефолтной глубины.
 *
 * Правило «собрать статические пути коллекции» (`generateStaticParams`) было
 * написано **пять раз** — теми же страницами (минус `projects`, у которого
 * статические пути строит соседний раздел).
 *
 * **Что стало.** Механизм (как идти в БД, чем оборачивать, какие параметры
 * запроса) — здесь. **Политика** (какая коллекция, читать ли черновик, какая
 * глубина и выборка) — **на месте вызова**: ровно так же, как набор ролей в
 * `server/auth/roles.ts` остаётся у вызывающего, а механизм проверки живёт в
 * `requireRoles.ts`. Поэтому расхождение копий стало **видимым**, а не
 * случайным, и правка правила в одном месте больше не может разъехаться с
 * другой.
 *
 * **Поведение прежнее, один в один.** Ни одна копия не меняет ни запрос, ни
 * его результат: те же параметры `find`, тот же `withRetry`, тот же возврат
 * (документ или `null`). Расхождение по черновику **намеренно сохранено** как
 * политика вызова — выравнивать его молча нельзя: это смена видимого
 * поведения (черновик услуги стал бы виден в предпросмотре), а обслуживание —
 * не «улучшение». Решение по нему — за владельцем
 * (`docs/followups/next-steps.md`).
 *
 * **Почему модуль лежит в `app/(frontend)/`, а не в `utilities/`.** `draftMode()`
 * читает cookie запроса — это рантайм Next. Модули из `utilities/` берут и
 * клиентские компоненты, а `next/headers` в клиентском бандле не резолвится.
 * Здесь же модуль заведомо вне цепочки `payload.config.ts` (она исполняется
 * вне Next-сборки, где `next/headers` не резолвится — тот же класс, что закрыт
 * для `utilities/clientIp.ts`).
 */

/** Коллекция Payload, из которой читается документ. */
export type Collection = CollectionSlug

/**
 * Параметры правила «найти документ коллекции по slug».
 *
 * Все поля — **политика вызова**: правило читает их как есть и ничего не
 * подставляет по умолчанию, кроме честного дефолта Payload.
 */
export type DocBySlugOptions = {
  /** Коллекция, из которой читаем документ. */
  collection: Collection
  /**
   * Читать ли черновик (режим предпросмотра Next, `draftMode()`).
   *
   * `true` — читаем черновик, когда режим предпросмотра включён, и обходим
   * контроль доступа (иначе черновик не виден даже автору).
   *
   * `false` — читаем **только опубликованное**, режим предпросмотра здесь не
   * учитывается вовсе. Именно так было в `services` и `products`; политика
   * сохранена как есть.
   */
  drafts: boolean
  /** Глубина populate. Не задана — дефолт Payload (как было). */
  depth?: number
  /** Поля выборки. Не заданы — документ читается целиком (как было). */
  select?: unknown
}

/** Параметры запроса `find` для правила «документ по slug». */
export type DocBySlugFindArgs = {
  collection: Collection
  draft: boolean
  limit: number
  overrideAccess: boolean
  pagination: boolean
  where: { slug: { equals: string } }
  depth?: number
  select?: unknown
}

/**
 * Параметры запроса `find` — **чистая функция**, чтобы правило проверялось
 * тестом без БД и без сети: тест видит ровно те параметры, которые уходят в
 * Payload.
 */
export const docBySlugFindArgs = (
  options: DocBySlugOptions,
  input: { slug: string; draft: boolean },
): DocBySlugFindArgs => {
  const args: DocBySlugFindArgs = {
    collection: options.collection,
    draft: input.draft,
    limit: 1,
    overrideAccess: input.draft,
    pagination: false,
    where: { slug: { equals: input.slug } },
  }
  if (options.depth !== undefined) args.depth = options.depth
  if (options.select !== undefined) args.select = options.select
  return args
}

/**
 * Запрос документа коллекции по slug — **одно место**.
 *
 * **Ключ мемоизации — примитив (строка), а не объект.** Промежуточный слой React
 * `cache()` кладёт **объектные аргументы в `WeakMap` (по идентичности), а
 * примитивы — в `Map` (по значению)** (`react/cjs/react.react-server.development.js`,
 * тело `exports.cache`). Раньше сюда передавался объект-литерал `{ slug }`,
 * то есть **на каждый вызов — новый объект**, а значит **промах кэша**: мемоизация
 * не работала вообще, и каждый вызов места делал **свой** запрос в БД.
 *
 * Цена была не абстрактной. На странице проекта документ читают **три раза** —
 * layout, `generateMetadata` и тело страницы (`app/(frontend)/projects/[slug]/…`),
 * и все три запроса были **одинаковыми**: `SELECT … FROM projects WHERE slug = $1
 * LIMIT 1`. Каждый такой `payload.find` создаёт свой `req` и свой DataLoader
 * (`payload/dist/utilities/createLocalReq.js`), поэтому population глубины `1`
 * (`heroImage`, `logo`, `gallery[].image`) тоже уезжал в БД **трижды** — три
 * одинаковых `SELECT … FROM media WHERE id IN (…)`.
 *
 * Итого на запрос к `/projects/<slug>/feed` (страница `force-dynamic`, то есть
 * **на каждый** запрос) уходило **4 лишних обращения к БД** из примерно 11 —
 * около **36 %** всех обращений страницы.
 *
 * **Почему это не «смена поведения», а починка объявленного намерения.** Код
 * прямо просил React`а об **один** запрос на документ; `cache()` для этого и
 * написан. Мемоизация молча не работала — и платила за это БД. С ключом-строкой
 * запрос действительно становится один.
 *
 * **Что при этом НЕ меняется:**
 *
 *   - **сам запрос** — `docBySlugFindArgs` не тронут: те же `limit: 1`,
 *     `pagination: false`, `where: { slug: { equals } }`, `depth`, `select`,
 *     тот же `withRetry` (pool #040);
 *   - **контроль доступа** — `overrideAccess` считается из `draftMode()`
 *     **внутри** функции, как и раньше;
 *   - **кэширование** — это по-прежнему мемоизация **в пределах одного запроса**
 *     (React `cache()` — request-scoped), а не `unstable_cache`: TTL, теги и
 *     инвалидация не затронуты;
 *   - **ошибки** — React `cache()` кладёт в кэш и **отказ** тоже: последующие
 *     вызовы получают **тот же** объект ошибки. Раньше три вызова делали три
 *     независимые попытки и могли упасть по-разному; теперь — одна попытка с
 *     ретраями и один и тот же отказ на всех трёх. Это ровно то, что значит
 *     «один запрос на документ»: при упавшей БД страница падает **один** раз,
 *     а не три, и ретраи не умножаются на тройку.
 *
 * @param options политика вызова (коллекция, черновик, глубина, выборка)
 * @returns документ или `null`, если его нет
 */
export const makeDocBySlugQuery = <T = unknown>(options: DocBySlugOptions) =>
  cache(async (slug: string): Promise<T | null> => {
    // Черновик — только там, где вызывающий его просит. Читать `draftMode()`
    // там, где его раньше не читали, нельзя: это изменило бы видимость
    // документа (см. политику `drafts`).
    const draft = options.drafts ? (await draftMode()).isEnabled : false

    const payload = await getPayload({ config: configPromise })

    // pool #040: ретрай против транзиентного сбоя БД. Бросает после ретраев →
    // ISR не кэширует ложный 404; null (0 docs) = реально нет → штатный 404.
    const result = (await withRetry(() =>
      payload.find(docBySlugFindArgs(options, { slug, draft }) as never),
    )) as { docs?: unknown[] }

    return (result.docs?.[0] as T | undefined) || null
  })

/** Параметры правила «собрать статические пути коллекции». */
export type StaticParamsOptions = {
  /** Коллекция, из которой берутся документы. */
  collection: Collection
  /** Слаги, которые в статические пути не попадают. */
  exclude?: readonly string[]
}

/** Параметры запроса `find` для правила «статические пути коллекции». */
export type StaticParamsFindArgs = {
  collection: Collection
  draft: boolean
  limit: number
  overrideAccess: boolean
  pagination: boolean
  select: { slug: true }
}

/**
 * Параметры запроса `find` для статических путей — **чистая функция**.
 *
 * ⚠️ `limit: 1000` вместе с `pagination: false` — это тот же граблик, что
 * разбирали в `utilities/sitemap.ts`: в Payload явный `limit` побеждает
 * `pagination: false`, то есть выборка обрезается тысячей записей. Здесь
 * обрезание **не ломает страницу** (маршруты вне списка достраиваются по
 * требованию, `dynamicParams` по умолчанию `true`), поэтому поведение
 * сохранено как есть; расхождение с правилом карт сайта зафиксировано в
 * `docs/followups/next-steps.md`.
 */
export const staticParamsFindArgs = (options: StaticParamsOptions): StaticParamsFindArgs => ({
  collection: options.collection,
  draft: false,
  limit: 1000,
  overrideAccess: false,
  pagination: false,
  select: { slug: true },
})

/**
 * Статические пути коллекции — **одно место**.
 *
 * @param options политика вызова (коллекция, исключённые слаги)
 * @returns список `{ slug }` для `generateStaticParams`
 */
export const collectionStaticParams = async (
  options: StaticParamsOptions,
): Promise<{ slug: string }[]> => {
  const payload = await getPayload({ config: configPromise })
  const result = (await payload.find(staticParamsFindArgs(options) as never)) as {
    docs?: { slug?: string }[]
  }

  const excluded = new Set(options.exclude ?? [])
  const docs = result.docs ?? []

  return docs.filter((doc) => !excluded.has(doc.slug as string)).map((doc) => ({ slug: doc.slug as string }))
}
