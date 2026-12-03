import type { Metadata } from 'next/types'

import { CollectionArchive } from '@/components/CollectionArchive'
import { PageRange } from '@/components/PageRange'
import { Pagination } from '@/components/Pagination'
import configPromise from '@payload-config'
import { getPayload } from 'payload'
import React from 'react'
import { HeaderThemeSetter } from '@/providers/HeaderTheme/HeaderThemeSetter'
import { notFound } from 'next/navigation'
import { Breadcrumbs } from '@/components/Breadcrumbs'
import { AdminManageActions } from '@/components/AdminOverlay'
import { withRetry } from '@/utilities/withRetry'

export const revalidate = 600

type Args = {
  params: Promise<{
    pageNumber: string
  }>
}

export default async function Page({ params: paramsPromise }: Args) {
  const { pageNumber } = await paramsPromise
  const payload = await getPayload({ config: configPromise })

  const sanitizedPageNumber = Number(pageNumber)

  if (!Number.isInteger(sanitizedPageNumber)) notFound()

  // pool #040: ретрай транзиентного сбоя БД (бросает → ISR не кэширует пустым).
  const posts = await withRetry(() =>
    payload.find({
      collection: 'posts',
      depth: 1,
      limit: 12,
      page: sanitizedPageNumber,
      overrideAccess: false,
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
    <div className="pt-24 pb-24">
      <HeaderThemeSetter theme="light" />
      <div className="container">
        <Breadcrumbs
          items={[
            { href: '/', label: 'Главная' },
            { href: '/posts', label: 'Посты' },
            { label: `Страница ${pageNumber}` },
          ]}
        />
      </div>
      <div className="container mb-16 flex flex-wrap items-start justify-between gap-4">
        <div className="prose dark:prose-invert max-w-none">
          <h1 className="text-3xl font-semibold">Посты</h1>
        </div>
        <AdminManageActions addLabel="Добавить пост" addUrl="/admin/collections/posts/create" />
      </div>

      <div className="container mb-8">
        <PageRange
          collection="posts"
          currentPage={posts.page}
          limit={12}
          totalDocs={posts.totalDocs}
        />
      </div>

      <CollectionArchive posts={posts.docs} />

      <div className="container">
        {posts?.page && posts?.totalPages > 1 && (
          <Pagination page={posts.page} totalPages={posts.totalPages} />
        )}
      </div>
    </div>
  )
}

export async function generateMetadata({ params: paramsPromise }: Args): Promise<Metadata> {
  const { pageNumber } = await paramsPromise
  return {
    title: `Посты — страница ${pageNumber || ''} | Жемчужина Вятки`,
    description:
      'Новости и публикации усадьбы Гоньба: события, мастер-классы и жизнь проектов в Малмыжском районе Кировской области.',
  }
}

export async function generateStaticParams() {
  const payload = await getPayload({ config: configPromise })
  const { totalDocs } = await payload.count({
    collection: 'posts',
    overrideAccess: false,
  })

  const totalPages = Math.ceil(totalDocs / 12)

  const pages: { pageNumber: string }[] = []

  for (let i = 1; i <= totalPages; i++) {
    pages.push({ pageNumber: String(i) })
  }

  return pages
}
