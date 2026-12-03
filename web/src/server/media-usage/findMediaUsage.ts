import type { Payload } from 'payload'

import { ALL_MEDIA_SOURCES, COLLECTION_META, type MediaSource } from './sources'

/**
 * Usage engine — finds every document/global that references the given Media.
 *
 * Strategy: one parameterized `UNION ALL` over the verified source map
 * (`sources.ts`), run via `payload.db.pool` (same raw-SQL escape hatch the FTS
 * search uses). Covers FK columns, gallery/block arrays, and Lexical upload
 * nodes inside `jsonb` rich-text (which Payload does NOT track in `*_rels`) —
 * both in main tables AND in `_<coll>_v` version tables (draft-only ссылки, что
 * не попали в main, пока черновик не опубликован; считается latest-версия).
 * Doc titles are then hydrated through the Local API.
 *
 * **Один запрос — на набор id (промт КАРМАНА #943).** `$1` — это массив id
 * (`int[]`), а не одно число. Раньше движок умел только одно id за запрос, и
 * проверка «где используется файл» для папки (десятки файлов) требовала бы
 * десятков проходов по карте. Теперь набор id — это **один** проход.
 *
 * **Отбор по richtext — точный, а не «подстрока в JSON».** Ссылка на медиа в
 * richtext лежит в Lexical upload-узле `{type:'upload', relationTo:'media',
 * value:<id>}`; она **не** регистрируется в `*_rels`-таблицах, поэтому
 * `payload.find` с `where` её не находит в принципе (это зафиксировано ещё в
 * `docs/plans/media-library-integrity.md`, C.1). Здесь узел ищется прямо в
 * `jsonb` и сверяется с набором id.
 *
 * Только `$1` (массив id) динамичен — все table/column/label литералы берутся
 * из статической карты, поэтому собранный SQL инъекционно-безопасен.
 */

/**
 * Рекурсивный поиск Lexical upload-узлов в `jsonb`.
 *
 * `$.**` в lax-режиме разворачивает и объекты, и массивы, поэтому узел
 * находится на любой глубине richtext — в том числе внутри блока страницы.
 */
const UPLOAD_NODE_PATH = `'$.** ? (@.type == "upload" && @.relationTo == "media")'`

/**
 * Совпадение richtext-колонки с **набором** id.
 *
 * `jsonb_path_query` отдаёт все upload-узлы, `node->>'value'` — id внутри
 * узла. Сравнение идёт **текстом**, а не приведением к `int`: не-numeric
 * значение внутри узла не роняет запрос, а просто не совпадает.
 */
const richtextMatch = (col: string) =>
  `EXISTS (SELECT 1 FROM jsonb_path_query(t.${col}, ${UPLOAD_NODE_PATH}) AS node WHERE node->>'value' = ANY(SELECT unnest($1::int[])::text))`

const sqlStr = (s: string) => `'${s.replace(/'/g, "''")}'`

function selectFor(src: MediaSource): string {
  const cond = src.match === 'fk' ? `t.${src.col} = ANY($1::int[])` : richtextMatch(src.col)

  const c = sqlStr(src.collection)
  const f = sqlStr(src.field)

  // Версионный (`_v`) источник: doc_id берётся из `<versionTable>.parent_id`, и
  // считается только latest-версия (текущее состояние черновика). `hops` здесь —
  // шаги от `table` до строки `_<coll>_v`, а не до документа.
  if (src.versionTable) {
    const vt = src.versionTable
    if (src.hops === 0) {
      // table === versionTable: сама `_<coll>_v` несёт и version_-колонку, и parent_id/latest.
      return `SELECT ${c}::text AS collection, t.parent_id::int AS doc_id, ${f}::text AS field FROM ${src.table} t WHERE t.latest IS TRUE AND t.parent_id IS NOT NULL AND ${cond}`
    }
    if (src.hops === 1) {
      return `SELECT ${c}::text AS collection, vv.parent_id::int AS doc_id, ${f}::text AS field FROM ${src.table} t JOIN ${vt} vv ON t._parent_id = vv.id WHERE vv.latest IS TRUE AND vv.parent_id IS NOT NULL AND ${cond}`
    }
    // hops === 2: items -> via (block) -> _<coll>_v -> doc
    return `SELECT ${c}::text AS collection, vv.parent_id::int AS doc_id, ${f}::text AS field FROM ${src.table} t JOIN ${src.via} v ON t._parent_id = v.id JOIN ${vt} vv ON v._parent_id = vv.id WHERE vv.latest IS TRUE AND vv.parent_id IS NOT NULL AND ${cond}`
  }

  if (src.hops === 0) {
    return `SELECT ${c}::text AS collection, t.id::int AS doc_id, ${f}::text AS field FROM ${src.table} t WHERE ${cond}`
  }
  if (src.hops === 1) {
    return `SELECT ${c}::text AS collection, t._parent_id::int AS doc_id, ${f}::text AS field FROM ${src.table} t WHERE t._parent_id IS NOT NULL AND ${cond}`
  }
  // hops === 2: items -> via (block) -> doc
  return `SELECT ${c}::text AS collection, v._parent_id::int AS doc_id, ${f}::text AS field FROM ${src.table} t JOIN ${src.via} v ON t._parent_id = v.id WHERE v._parent_id IS NOT NULL AND ${cond}`
}

/** The full UNION ALL query (exported for unit testing — no DB needed). */
export function buildUsageQuery(): string {
  return ALL_MEDIA_SOURCES.map(selectFor).join('\nUNION ALL\n')
}

export type MediaUsage = {
  collection: string
  label: string
  isGlobal: boolean
  docId: number | null
  title: string | null
  /** slug документа (для коллекций, у которых он есть) */
  slug: string | null
  /** distinct places within the doc, e.g. ['Обложка', 'В тексте'] */
  fields: string[]
  adminUrl: string | null
  frontendUrl: string | null
}

export type MediaUsageResult = {
  mediaId: number
  /** number of distinct referencing docs/globals */
  total: number
  usages: MediaUsage[]
}

/** Ответ по **набору** id: те же места использования, но одним проходом по карте. */
export type MediaUsagesByIdsResult = {
  mediaIds: number[]
  total: number
  usages: MediaUsage[]
}

type RawRow = { collection: string; doc_id: number | null; field: string }

/**
 * Найти все места, где используются перечисленные медиа.
 *
 * Один запрос на весь набор. Пустой набор — пустой ответ (запрос в БД не идёт).
 */
export async function findMediaUsagesByIds(
  payload: Payload,
  mediaIds: number[],
): Promise<MediaUsagesByIdsResult> {
  const ids = Array.from(new Set(mediaIds.filter((id) => Number.isInteger(id))))
  if (ids.length === 0) return { mediaIds: [], total: 0, usages: [] }

  const pool = (
    payload.db as unknown as {
      pool: {
        query: (text: string, params: unknown[]) => Promise<{ rows: RawRow[] }>
      }
    }
  ).pool

  const { rows } = await pool.query(buildUsageQuery(), [ids])

  // Group raw hits by (collection, docId), collecting distinct field labels.
  const grouped = new Map<string, { collection: string; docId: number | null; fields: Set<string> }>()
  const docIdsByCollection = new Map<string, Set<number>>()

  for (const row of rows) {
    const meta = COLLECTION_META[row.collection]
    if (!meta) continue
    const docId = meta.isGlobal ? null : row.doc_id
    const groupKey = `${row.collection}:${docId ?? 'global'}`
    let entry = grouped.get(groupKey)
    if (!entry) {
      entry = { collection: row.collection, docId, fields: new Set() }
      grouped.set(groupKey, entry)
    }
    entry.fields.add(row.field)
    if (!meta.isGlobal && typeof docId === 'number') {
      if (!docIdsByCollection.has(row.collection)) docIdsByCollection.set(row.collection, new Set())
      docIdsByCollection.get(row.collection)!.add(docId)
    }
  }

  // Hydrate titles/slugs per collection in one query each.
  const docMeta = new Map<string, { title: string | null; slug: string | null }>()
  for (const [collection, idSet] of docIdsByCollection) {
    const idsToLoad = Array.from(idSet)
    try {
      const res = await payload.find({
        collection: collection as never,
        where: { id: { in: idsToLoad } },
        depth: 0,
        limit: idsToLoad.length,
        pagination: false,
        overrideAccess: true,
      })
      const titleField = COLLECTION_META[collection]?.titleField ?? 'title'
      for (const doc of res.docs as Array<Record<string, unknown>>) {
        const title =
          (doc[titleField] as string | undefined) ||
          (doc.title as string | undefined) ||
          (doc.filename as string | undefined) ||
          (doc.slug as string | undefined) ||
          null
        docMeta.set(`${collection}:${doc.id}`, { title, slug: (doc.slug as string | undefined) ?? null })
      }
    } catch {
      // Unknown/!queryable collection — degrade gracefully to no title.
    }
  }

  const usages: MediaUsage[] = []
  for (const entry of grouped.values()) {
    const meta = COLLECTION_META[entry.collection]!
    const dm = entry.docId != null ? docMeta.get(`${entry.collection}:${entry.docId}`) : undefined
    const slug = dm?.slug ?? null
    usages.push({
      collection: entry.collection,
      label: meta.label,
      isGlobal: !!meta.isGlobal,
      docId: entry.docId,
      title: meta.isGlobal ? meta.label : (dm?.title ?? null),
      slug,
      fields: Array.from(entry.fields),
      adminUrl: meta.isGlobal
        ? `/admin/globals/${meta.key}`
        : entry.docId != null
          ? `/admin/collections/${entry.collection}/${entry.docId}`
          : null,
      frontendUrl: !meta.isGlobal && meta.frontend && slug ? meta.frontend(slug) : null,
    })
  }

  // Stable order: by collection label, then title.
  usages.sort((a, b) => a.label.localeCompare(b.label, 'ru') || (a.title || '').localeCompare(b.title || '', 'ru'))

  return { mediaIds: ids, total: usages.length, usages }
}

/**
 * Найти все места, где используется **одно** медиа.
 *
 * Тонкая обёртка над `findMediaUsagesByIds`: контракт прежний (`mediaId`
 * одним числом) — его читают safe-delete, `GET /api/media/usage` и скрипт
 * слияния дублей.
 */
export async function findMediaUsage(payload: Payload, mediaId: number): Promise<MediaUsageResult> {
  const result = await findMediaUsagesByIds(payload, [mediaId])
  return { mediaId, total: result.total, usages: result.usages }
}
