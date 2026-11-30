import { NextResponse } from 'next/server'

import { deleteObject } from '@/server/ugc/s3'
import { isKeyReferencedByAnotherSubmission, selectDeletableKeys } from '@/server/ugc/referencedKeys'
import { findByIdOrNull } from '@/server/payload/findById'
import { getPayloadClient, isOwnerOf, isStaffRequest, mutateRateOk } from '@/server/ugc/ugcOwner'
import { readIntegerId, readJsonObject } from '@/utilities/requestBody'

// Удалить «свою» публикацию (автор по токену) ИЛИ любую (персонал). Мягкое удаление:
// status='removed' (исчезает из ленты, строка остаётся для аудита) + удаление файлов из
// Object Storage (честное «удалить файл» + экономия места). Идемпотентно.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type MediaRow = { objectKey?: string | null; posterKey?: string | null }

export async function POST(req: Request) {
  if (!mutateRateOk(req.headers)) {
    return NextResponse.json({ error: 'Слишком много запросов. Попробуйте позже.' }, { status: 429 })
  }

  const body = await readJsonObject(req)
  const id = readIntegerId(body?.id)
  if (!id) return NextResponse.json({ error: 'Не указана публикация.' }, { status: 400 })

  const payload = await getPayloadClient()
  const sub = await findByIdOrNull<{
    status?: string | null
    ownerHash?: string | null
    ownerVisitor?: number | null
    objectKey?: string | null
    posterKey?: string | null
    media?: MediaRow[] | null
  }>(payload, 'submissions', id)
  if (!sub) {
    return NextResponse.json({ error: 'Публикация не найдена.' }, { status: 404 })
  }

  if (sub.status === 'removed') return NextResponse.json({ ok: true }, { status: 200 })

  const staff = await isStaffRequest(payload, req.headers)
  const isOwner = isOwnerOf(sub, req.headers)
  if (!staff && !isOwner) {
    return NextResponse.json({ error: 'Нет прав на удаление.' }, { status: 403 })
  }

  // Удаляем файлы из бакета (best-effort): обложку, её постер и ВСЕ доп. файлы поста —
  // но только те, на которые не ссылается другая публикация. Иначе «удалить своё» было
  // способом стереть чужой файл: достаточно сослаться на чужой ключ в своей записи
  // (ключи клиентские, уникальность верхнего objectKey обходится через media[]).
  const keys = [sub.objectKey, sub.posterKey]
  for (const m of sub.media ?? []) keys.push(m?.objectKey, m?.posterKey)
  const { deletable, kept } = await selectDeletableKeys(keys, (key) =>
    isKeyReferencedByAnotherSubmission(payload, id, key),
  )
  if (kept.length > 0) {
    // Имена ключей не логируем (в них uuid чужой публикации) — только счётчик.
    console.warn(`[ugc] удаление #${id}: ${kept.length} ключ(ей) оставлено — на них ссылаются другие публикации`)
  }
  for (const key of deletable) await deleteObject(key)

  await payload.update({
    collection: 'submissions',
    id,
    data: {
      status: 'removed',
      hiddenReason: isOwner && !staff ? 'удалено автором' : 'удалено персоналом',
    },
    overrideAccess: true,
  })

  return NextResponse.json({ ok: true }, { status: 200 })
}
