import type { Metadata } from 'next'

import { PayloadRedirects } from '@/components/PayloadRedirects'
import type { RequiredDataFromCollectionSlug } from 'payload'
import { draftMode } from 'next/headers'
import React from 'react'
import { homeStatic } from '@/endpoints/seed/home-static'

import { collectionStaticParams, makeDocBySlugQuery } from '@/app/(frontend)/queries/collectionDoc'
import { RenderBlocks } from '@/blocks/RenderBlocks'
import { RenderHero } from '@/heros/RenderHero'
import { generateMeta } from '@/utilities/generateMeta'
import { readSlugParam } from '@/utilities/slugParam'
import { HeaderThemeSetter } from '@/providers/HeaderTheme/HeaderThemeSetter'
import { LivePreviewListener } from '@/components/LivePreviewListener'
import { Breadcrumbs } from '@/components/Breadcrumbs'
import { PageEditor } from '@/components/InlineEdit/PageEditor.client'

export async function generateStaticParams() {
  // Правило «собрать статические пути коллекции» живёт в одном месте
  // (`app/(frontend)/queries/collectionDoc.ts`). Здесь — только политика:
  // коллекция `pages` и слаг `home`, который в статические пути не попадает.
  return collectionStaticParams({ collection: 'pages', exclude: ['home'] })
}

type Args = {
  params: Promise<{
    slug?: string
  }>
}

export default async function Page({ params: paramsPromise }: Args) {
  const { isEnabled: draft } = await draftMode()
  const { slug = 'home' } = await paramsPromise
  // Slug из параметра маршрута — **уже декодирован Next** (`readSlugParam`).
  // Повторный `decodeURIComponent` здесь был «вторым разбором уже разобранного»:
  // slug с буквальным `%` ронял страницу в 500, а slug с буквальным `%XX`
  // искался как другой адрес. См. `utilities/slugParam.ts`.
  const slugParam = readSlugParam(slug)
  const url = '/' + slugParam
  let page: RequiredDataFromCollectionSlug<'pages'> | null

  page = await queryPageBySlug({
    slug: slugParam,
  })

  // Remove this code once your website is seeded
  if (!page && slug === 'home') {
    page = homeStatic
  }

  if (!page) {
    return <PayloadRedirects url={url} />
  }

  const { hero, layout } = page

  return (
    <>
      <article className="pt-16 pb-24">
        <div className="container">
          <Breadcrumbs
            items={[
              { href: '/', label: 'Главная' },
              { label: page.title || slugParam },
            ]}
          />
        </div>
        <HeaderThemeSetter theme="light" />
        {/* Allows redirects for valid pages too */}
        <PayloadRedirects disableNotFound url={url} />

        {draft && <LivePreviewListener />}

        <RenderHero {...hero} />
        {page.id ? <PageEditor id={page.id} title={page.title || ''} /> : null}
        <RenderBlocks blocks={layout} collectionSlug="pages" pageId={page.id} />
      </article>
    </>
  )
}

export async function generateMetadata({ params: paramsPromise }: Args): Promise<Metadata> {
  const { slug = 'home' } = await paramsPromise
  // Тот же slug, что и на странице: значение из параметра маршрута (Next уже
  // декодировал его) — см. `utilities/slugParam.ts`.
  const slugParam = readSlugParam(slug)
  const page = await queryPageBySlug({
    slug: slugParam,
  })

  return generateMeta({ doc: page })
}

// Политика вызова: коллекция `pages` и режим предпросмотра Next
// (`draftMode()`). Механизм запроса — в общем модуле.
const queryPageBySlug = makeDocBySlugQuery<RequiredDataFromCollectionSlug<'pages'>>({
  collection: 'pages',
  drafts: true,
})
