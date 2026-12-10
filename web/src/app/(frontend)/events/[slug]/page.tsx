import type { Metadata } from 'next'

import React from 'react'

import { PayloadRedirects } from '@/components/PayloadRedirects'
import { Media } from '@/components/Media'
import RichText from '@/components/RichText'
import type { Event } from '@/payload-types'
import { Breadcrumbs } from '@/components/Breadcrumbs'
import { AdminOverlay } from '@/components/AdminOverlay'
import { collectionStaticParams, makeDocBySlugQuery } from '@/app/(frontend)/queries/collectionDoc'
import { generateMeta } from '@/utilities/generateMeta'
import { formatDateTime, toDate } from '@/utilities/formatDate'
import { readSlugParam } from '@/utilities/slugParam'
import { JsonLd } from '@/components/seo/JsonLd'
import { eventJsonLd } from '@/seo/jsonld'

export async function generateStaticParams() {
  // Правило «собрать статические пути коллекции» живёт в одном месте
  // (`app/(frontend)/queries/collectionDoc.ts`). Здесь — только политика:
  // коллекция `events`.
  return collectionStaticParams({ collection: 'events' })
}

type Args = {
  params: Promise<{
    slug?: string
  }>
}

// Карточка события отдавалась совсем без <title> (рекомендация Вебмастера
// 22.10): у маршрута не было generateMetadata. Заголовок — title документа,
// описание — summary.
export async function generateMetadata({ params: paramsPromise }: Args): Promise<Metadata> {
  const { slug = '' } = await paramsPromise
  // Slug из параметра маршрута — **уже декодирован Next** (`readSlugParam`).
  // Повторный `decodeURIComponent` здесь был «вторым разбором уже разобранного»:
  // slug с буквальным `%` ронял страницу в 500, а slug с буквальным `%XX`
  // искался как другой адрес. См. `utilities/slugParam.ts`.
  const slugParam = readSlugParam(slug)
  const event = await queryEventBySlug({ slug: slugParam })

  return generateMeta({ doc: event })
}

export default async function EventPage({ params: paramsPromise }: Args) {
  const { slug = '' } = await paramsPromise
  const slugParam = readSlugParam(slug)
  const url = `/events/${slugParam}`

  const event = await queryEventBySlug({ slug: slugParam })
  if (!event) return <PayloadRedirects url={url} />
  const eventEditUrl = `/admin/collections/events/${event.id}`

  return (
    <AdminOverlay
      addLabel="Добавить контент"
      addUrl={eventEditUrl}
      editLabel="Редактировать"
      editUrl={eventEditUrl}
      label="событие"
    >
      <article className="pt-16 pb-16">
        <JsonLd data={eventJsonLd(event, url)} />
        <div className="container">
          <Breadcrumbs
            items={[
              { href: '/', label: 'Главная' },
              { href: '/events', label: 'События' },
              { label: event.title || slugParam },
            ]}
          />
        </div>
        <div className="container">
          <h1 className="text-3xl font-semibold">{event.title}</h1>
          {event.summary && <p className="mt-2 text-sm text-muted-foreground">{event.summary}</p>}
          {event.startDate && (
            <p className="mt-2 text-sm text-muted-foreground">
              {formatDateTime(toDate(event.startDate))}
            </p>
          )}
        </div>
        {event.heroImage && typeof event.heroImage !== 'string' && (
          <div className="container mt-6">
            <Media resource={event.heroImage} className="rounded-xl" />
          </div>
        )}
        {event.content && (
          <div className="container mt-6">
            <RichText data={event.content} enableGutter={false} />
          </div>
        )}
        {event.gallery && event.gallery.length > 0 && (
          <div className="container mt-8 grid gap-4 md:grid-cols-2">
            {event.gallery.map((item: NonNullable<Event['gallery']>[number], index: number) => (
              <div key={index} className="space-y-2">
                <Media resource={item.image} className="rounded-lg" />
                {item.caption && <p className="text-sm text-muted-foreground">{item.caption}</p>}
              </div>
            ))}
          </div>
        )}
        <PayloadRedirects disableNotFound url={url} />
      </article>
    </AdminOverlay>
  )
}

// Политика вызова: коллекция `events` и режим предпросмотра Next
// (`draftMode()`). Механизм запроса — в общем модуле.
const queryEventBySlug = makeDocBySlugQuery<Event>({
  collection: 'events',
  drafts: true,
})
