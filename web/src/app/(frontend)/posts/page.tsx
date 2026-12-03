import type { Metadata } from 'next/types'

import { CollectionArchive } from '@/components/CollectionArchive'
import { PageRange } from '@/components/PageRange'
import { Pagination } from '@/components/Pagination'
import configPromise from '@payload-config'
import { getPayload } from 'payload'
import React from 'react'
import { HeaderThemeSetter } from '@/providers/HeaderTheme/HeaderThemeSetter'
import { Breadcrumbs } from '@/components/Breadcrumbs'
import { AdminManageActions } from '@/components/AdminOverlay'
import { withRetry } from '@/utilities/withRetry'

export const dynamic = 'force-static'
export const revalidate = 600

export default async function Page() {
  const payload = await getPayload({ config: configPromise })

  // pool #040: ретрай транзиентного сбоя БД (бросает → ISR не кэширует пустым).
  const posts = await withRetry(() =>
    payload.find({
      collection: 'posts',
      depth: 1,
      limit: 12,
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
        <Breadcrumbs items={[{ href: '/', label: 'Главная' }, { label: 'Посты' }]} />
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
        {posts.totalPages > 1 && posts.page && (
          <Pagination page={posts.page} totalPages={posts.totalPages} />
        )}
      </div>
    </div>
  )
}

export function generateMetadata(): Metadata {
  return {
    title: 'Посты — Жемчужина Вятки',
    description:
      'Новости и публикации усадьбы Гоньба: события, мастер-классы и жизнь проектов в Малмыжском районе Кировской области.',
  }
}
