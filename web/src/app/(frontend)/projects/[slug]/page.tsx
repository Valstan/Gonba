import Link from 'next/link'
import { notFound } from 'next/navigation'
import configPromise from '@payload-config'
import { getPayload } from 'payload'

import { Breadcrumbs } from '@/components/Breadcrumbs'
import { CollectionArchive } from '@/components/CollectionArchive'
import { AdminOverlay } from '@/components/AdminOverlay'
import { Media } from '@/components/Media'
import RichText from '@/components/RichText'
import { ProjectDetailEditor } from '@/components/InlineEdit/ProjectDetailEditor.client'
import { queryProjectBySlug } from '../queries'
import { readSlugParam } from '@/utilities/slugParam'
import { formatLongDate, toDate } from '@/utilities/formatDate'
import { withRetry } from '@/utilities/withRetry'
import { projectCoverArt, projectEyebrow, projectNarrative } from '@/components/ProjectWorld/theme'

type Args = {
  params: Promise<{
    slug?: string
  }>
}

export async function generateMetadata({ params: paramsPromise }: Args) {
  const { slug = '' } = await paramsPromise
  const project = await queryProjectBySlug({ slug })
  if (!project) return { title: 'Проект не найден' }

  return {
    title: `${project.title} | Проект`,
    description: projectNarrative(project),
  }
}

export default async function ProjectPage({ params: paramsPromise }: Args) {
  const { slug = '' } = await paramsPromise
  // Slug из параметра маршрута — **уже декодирован Next** (`readSlugParam`).
  // Повторный `decodeURIComponent` здесь был «вторым разбором уже разобранного»:
  // slug с буквальным `%` ронял страницу в 500, а slug с буквальным `%XX`
  // искался как другой адрес. См. `utilities/slugParam.ts`.
  const slugParam = readSlugParam(slug)
  const project = await queryProjectBySlug({ slug: slugParam })
  if (!project) return notFound()

  const payload = await getPayload({ config: configPromise })
  const projectId = project.id
  const projectEditUrl = `/admin/collections/projects/${projectId}`
  const narrative = projectNarrative(project)
  const enabledSections = Array.isArray(project.enabledSections) && project.enabledSections.length > 0 ? project.enabledSections : null

  // Данные для inline-редактора проекта (depth=1 → heroImage уже объект с url).
  const heroImage = project.heroImage as { id?: number | string; url?: string | null } | number | string | null | undefined
  const heroImageId =
    heroImage && typeof heroImage === 'object'
      ? heroImage.id ?? null
      : typeof heroImage === 'number' || typeof heroImage === 'string'
        ? heroImage
        : null
  const heroImageUrl = heroImage && typeof heroImage === 'object' ? heroImage.url ?? null : null

  // Галерея для inline-редактора (depth=1 → image уже объект с url).
  const galleryItems = Array.isArray(project.gallery)
    ? project.gallery.map((it) => {
        const img = it?.image as { id?: number | string; url?: string | null } | number | string | null | undefined
        const imageId =
          img && typeof img === 'object' ? img.id ?? null : typeof img === 'number' || typeof img === 'string' ? img : null
        const imageUrl = img && typeof img === 'object' ? img.url ?? null : null
        return { id: it?.id ?? null, imageId, imageUrl, caption: it?.caption || '' }
      })
    : []

  // pool #040: каждый запрос с ретраем транзиентного сбоя БД (бросает → ISR не
  // кэширует пустым). Promise.all отклонится при стойком сбое → рендер прерван.
  const [featuredPosts, upcomingEvents, projectServices] = await Promise.all([
    withRetry(() =>
      payload.find({
        collection: 'posts',
        depth: 1,
        limit: 3,
        where: {
          or: [{ project: { equals: projectId } }, { relatedProjects: { equals: projectId } }],
        },
        sort: '-publishedAt',
        overrideAccess: false,
        select: {
          title: true,
          slug: true,
          categories: true,
          meta: true,
        },
      }),
    ),
    withRetry(() =>
      payload.find({
        collection: 'events',
        depth: 1,
        limit: 3,
        where: {
          project: {
            equals: projectId,
          },
        },
        sort: 'startDate',
        overrideAccess: false,
      }),
    ),
    withRetry(() =>
      payload.find({
        collection: 'services',
        depth: 1,
        limit: 6,
        where: {
          project: {
            equals: projectId,
          },
        },
        sort: '-updatedAt',
        overrideAccess: false,
        select: {
          title: true,
          summary: true,
          slug: true,
          price: true,
          currency: true,
        },
      }),
    ),
  ])

  const hasFeed = !enabledSections || enabledSections.includes('feed') || enabledSections.includes('posts') || enabledSections.includes('events')
  const hasLavka = !enabledSections || enabledSections.includes('lavka') || enabledSections.includes('services') || enabledSections.includes('shop')
  const hasContactsSection = !enabledSections || enabledSections.includes('contacts')
  const hasGallerySection = !enabledSections || enabledSections.includes('gallery')
  return (
    <AdminOverlay
      addLabel="Добавить контент"
      addUrl={projectEditUrl}
      editLabel="Редактировать"
      editUrl={projectEditUrl}
      label="проект"
    >
      <article className="pb-20 pt-5 md:pt-8">
      <div className="container project-world-breadcrumbs">
        <Breadcrumbs
          items={[
            { href: '/', label: 'Главная' },
            { href: '/projects', label: 'Проекты' },
            { label: project.title || slugParam },
          ]}
        />
      </div>

      <header className="container project-world-hero">
        <div className="project-world-hero__art" aria-hidden />
        <div className="project-world-hero__content">
          <p className="project-world-hero__eyebrow">{projectEyebrow(project)}</p>
          <div className="flex items-start justify-between gap-3">
            <h1 className="project-world-hero__title">{project.title}</h1>
            <ProjectDetailEditor
              project={{
                id: projectId,
                title: project.title || '',
                summary: project.summary || '',
                description: project.description,
                heroImageId,
                heroImageUrl,
                contacts: {
                  phone: project.contacts?.phone || '',
                  email: project.contacts?.email || '',
                  whatsApp: project.contacts?.whatsApp || '',
                },
                location: {
                  address: project.location?.address || '',
                  mapUrl: project.location?.mapUrl || '',
                  coordinates: project.location?.coordinates || '',
                },
                gallery: galleryItems,
              }}
            />
          </div>
          <p className="project-world-hero__summary">{narrative}</p>

          <nav className="project-world-hero__actions" aria-label="Быстрый вход в проект">
            <Link href={`/projects/${project.slug}/feed`} className="project-world-hero__action is-primary">
              Что происходит
            </Link>
            <Link href={`/projects/${project.slug}/gallery`} className="project-world-hero__action">
              Смотреть фото
            </Link>
            <Link href={`/projects/${project.slug}/contacts`} className="project-world-hero__action">
              Связаться
            </Link>
          </nav>
        </div>
      </header>

      <div className="container mt-8 grid gap-8 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section className="space-y-6">
          {project.heroImage && !projectCoverArt(project) ? <Media resource={project.heroImage} className="rounded-xl" /> : null}

          {project.description ? (
            <div className="rounded-2xl border border-border/80 bg-card/80 p-5">
              <h2 className="text-xl font-medium">О проекте</h2>
              <div className="mt-3">
                <RichText data={project.description} enableGutter={false} />
              </div>
            </div>
          ) : null}

          <div className="rounded-2xl border border-border/80 bg-card/80 p-5">
            <h2 className="text-xl font-medium">Жизнь проекта</h2>
            {hasFeed ? (
              upcomingEvents.docs.length > 0 || featuredPosts.docs.length > 0 ? (
                <>
                  {upcomingEvents.docs.length > 0 ? (
                    <ul className="mt-4 space-y-3">
                      {upcomingEvents.docs.map((event) => (
                        <li key={event.id}>
                          <Link href={`/projects/${project.slug}/feed?type=event`} className="text-sm hover:text-[var(--project-accent)]">
                            🗓 {event.title as string}
                          </Link>
                          {event.startDate ? (
                            <p className="text-xs text-muted-foreground">{formatLongDate(toDate(event.startDate))}</p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {featuredPosts.docs.length > 0 ? (
                    <div className="mt-4">
                      <CollectionArchive posts={featuredPosts.docs} />
                    </div>
                  ) : null}
                  <div className="mt-4">
                    <Link href={`/projects/${project.slug}/feed`} className="text-sm text-[var(--project-accent)] hover:underline">
                      Открыть ленту
                    </Link>
                  </div>
                </>
              ) : (
                <p className="mt-4 text-sm text-muted-foreground">Лента проекта скоро наполнится.</p>
              )
            ) : (
              <p className="mt-4 text-sm text-muted-foreground">Лента отключена для этого проекта.</p>
            )}
          </div>

          {hasGallerySection && project.gallery && project.gallery.length > 0 ? (
            <div className="rounded-2xl border border-border/80 bg-card/80 p-5">
              <h2 className="text-xl font-medium">Мини-галерея</h2>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                {project.gallery.slice(0, 4).map((item, index) => (
                  <div key={index} className="overflow-hidden rounded-xl border border-border/80">
                    {item.image ? <Media resource={item.image} className="h-full w-full" imgClassName="h-40 w-full object-cover" /> : null}
                  </div>
                ))}
              </div>
              <div className="mt-4">
                <Link href={`/projects/${project.slug}/gallery`} className="text-sm text-[var(--project-accent)] hover:underline">
                  Перейти в галерею
                </Link>
              </div>
            </div>
          ) : null}
        </section>

        <aside className="space-y-6">
          {hasContactsSection ? (
            <div className="rounded-2xl border border-border/80 bg-card/80 p-5">
              <h2 className="text-xl font-medium">Контакты</h2>
              <p className="mt-2 text-sm text-muted-foreground">Для связи и бронирования.</p>
              {project.location?.address ? <p className="mt-3 text-sm text-muted-foreground">Адрес: {project.location.address}</p> : null}
              {project.location?.mapUrl ? (
                <Link href={project.location.mapUrl} className="mt-3 inline-block text-sm text-[var(--project-accent)] hover:underline" rel="noreferrer">
                  Карта проезда
                </Link>
              ) : null}
              {project.contacts?.phone ? <p className="mt-2 text-sm text-muted-foreground">Телефон: {project.contacts.phone}</p> : null}
              {project.contacts?.email ? <p className="mt-2 text-sm text-muted-foreground">Email: {project.contacts.email}</p> : null}
              {project.contacts?.whatsApp ? <p className="mt-2 text-sm text-muted-foreground">WhatsApp: {project.contacts.whatsApp}</p> : null}
              <div className="mt-4">
                <Link href={`/projects/${project.slug}/contacts`} className="inline-flex rounded-full border border-border bg-background px-4 py-2 text-sm font-medium">
                  Полные контакты
                </Link>
              </div>
            </div>
          ) : null}

          <div className="rounded-2xl border border-border/80 bg-card/80 p-5">
            <h2 className="text-xl font-medium">Лавка</h2>
            {hasLavka ? (
              projectServices.docs.length > 0 ? (
                <ul className="mt-4 space-y-3 text-sm">
                  {projectServices.docs.map((service) => (
                    <li key={service.id}>
                      <Link href={`/projects/${project.slug}/lavka`} className="hover:text-[var(--project-accent)]">
                        {service.title || 'Услуга'}
                      </Link>
                      {service.summary ? <p className="mt-1 text-muted-foreground">{service.summary}</p> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-4 text-sm text-muted-foreground">Скоро здесь появятся предложения.</p>
              )
            ) : (
              <p className="mt-4 text-sm text-muted-foreground">Раздел «Лавка» отключен для этого проекта.</p>
            )}
            <Link href={`/projects/${project.slug}/lavka`} className="mt-4 inline-block text-sm text-[var(--project-accent)] hover:underline">
              Открыть Лавку →
            </Link>
          </div>
        </aside>
      </div>

      <div className="container mt-8">
        {hasGallerySection && project.gallery && project.gallery.length > 4 ? (
          <p className="text-sm text-muted-foreground">И ещё {project.gallery.length - 4} фото в полном блоке галерии.</p>
        ) : null}
      </div>
      </article>
    </AdminOverlay>
  )
}
