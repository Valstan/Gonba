import configPromise from '@payload-config'
import { getPayload } from 'payload'
import { notFound } from 'next/navigation'
import React from 'react'

import { CollectionArchive } from '@/components/CollectionArchive'
import { Breadcrumbs } from '@/components/Breadcrumbs'
import { PageRange } from '@/components/PageRange'
import { queryProjectBySlug } from '../../queries'
import { readPositiveInt } from '@/utilities/numbers'
import { withRetry } from '@/utilities/withRetry'

export const dynamic = 'force-static'
export const revalidate = 600

type Args = {
  params: Promise<{
    slug: string
  }>
  searchParams: Promise<{
    page?: string
  }>
}

export const generateMetadata = async ({ params }: Args) => {
  const { slug } = await params
  const project = await queryProjectBySlug({ slug })
  if (!project) {
    return {
      title: 'Проект не найден',
    }
  }

  return {
    title: `${project.title} — Блог`,
  }
}

export default async function ProjectPostsPage({ params: paramsPromise, searchParams: searchParamsPromise }: Args) {
  const { slug } = await paramsPromise
  const project = await queryProjectBySlug({ slug })
  if (!project) return notFound()

  const { page: pageParam } = await searchParamsPromise
  // Номер страницы — по общему канону разбора числа (`readPositiveInt`):
  // «число или числовая строка» — это номер страницы, всё остальное — нет.
  //
  // **Что было сломано.** Стояла **собственная копия** правила:
  // `Number.parseInt(pageParam || '1', 10)` + `Number.isInteger(page) && page > 0`.
  // Гвард отсекал ноль и отрицательные (то есть `offset` не мог стать
  // отрицательным), но **не отсекал огромные числа**: `parseInt` их не
  // ограничивал, а `Number.isInteger(1e20)` — истина. То есть
  // `/projects/<slug>/posts?page=99999999999999999999` доезжал до
  // `payload.find({ page: 1e20 })` → Drizzle: `offset = 1.2e21` → Postgres:
  // **«bigint out of range»** → **500 на публичной странице**.
  //
  // Правило теперь **одно на проект** (`utilities/numbers.ts`), а не копия в
  // каждом маршруте: мусорный номер страницы → первая страница (как и было),
  // а число вне диапазона Postgres → тоже первая страница, а не 500.
  const currentPage = readPositiveInt(pageParam) ?? 1

  const payload = await getPayload({ config: configPromise })
  // pool #040: ретрай транзиентного сбоя БД (бросает → ISR не кэширует пустым).
  const postsResult = await withRetry(() =>
    payload.find({
      collection: 'posts',
      depth: 1,
      page: currentPage,
      limit: 12,
      sort: '-publishedAt',
      overrideAccess: false,
      where: {
        or: [{ project: { equals: project.id } }, { relatedProjects: { equals: project.id } }],
      },
      select: {
        title: true,
        slug: true,
        categories: true,
        meta: true,
        heroImage: true,
      },
    }),
  )

  return (
    <main className="pb-20 pt-24">
      <section className="container">
        <Breadcrumbs
          items={[
            { href: '/', label: 'Главная' },
            { href: '/projects', label: 'Проекты' },
            { href: `/projects/${project.slug}`, label: project.title },
            { label: 'Блог' },
          ]}
        />
        <h1 className="mt-6 text-3xl font-semibold">Блог проекта</h1>
      </section>

      <section className="mt-8">
        <PageRange
          currentPage={postsResult.page || 1}
          limit={12}
          totalDocs={postsResult.totalDocs}
          collection="posts"
          className="container"
        />
        {postsResult.totalDocs > 0 ? <CollectionArchive posts={postsResult.docs} /> : <p className="container text-sm text-muted-foreground">Публикаций в этом проекте пока нет.</p>}
      </section>
    </main>
  )
}
