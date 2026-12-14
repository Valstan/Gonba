import type { Metadata } from 'next'

import { RelatedPosts } from '@/blocks/RelatedPosts/Component'
import { PayloadRedirects } from '@/components/PayloadRedirects'
import { draftMode } from 'next/headers'
import React from 'react'
import RichText from '@/components/RichText'

import type { Post } from '@/payload-types'

import { collectionStaticParams, makeDocBySlugQuery } from '@/app/(frontend)/queries/collectionDoc'
import { PostHero } from '@/heros/PostHero'
import { generateMeta } from '@/utilities/generateMeta'
import { readSlugParam } from '@/utilities/slugParam'
import { JsonLd } from '@/components/seo/JsonLd'
import { articleJsonLd } from '@/seo/jsonld'
import { HeaderThemeSetter } from '@/providers/HeaderTheme/HeaderThemeSetter'
import { LivePreviewListener } from '@/components/LivePreviewListener'
import { Breadcrumbs } from '@/components/Breadcrumbs'
import { PostEditor } from '@/components/InlineEdit/PostEditor.client'

export async function generateStaticParams() {
  // Правило «собрать статические пути коллекции» живёт в одном месте
  // (`app/(frontend)/queries/collectionDoc.ts`). Здесь — только политика:
  // коллекция `posts`.
  return collectionStaticParams({ collection: 'posts' })
}

type Args = {
  params: Promise<{
    slug?: string
  }>
}

export default async function Post({ params: paramsPromise }: Args) {
  const tRender = Date.now()
  console.log(`[prerender] page start ${new Date().toISOString()}`)
  const tDraft = Date.now()
  const { isEnabled: draft } = await draftMode()
  console.log(`[prerender] page draftMode ${Date.now() - tDraft}ms`)
  const { slug = '' } = await paramsPromise
  // Slug из параметра маршрута — **уже декодирован Next** (`readSlugParam`).
  // Повторный `decodeURIComponent` здесь был «вторым разбором уже разобранного»:
  // slug с буквальным `%` ронял страницу в 500, а slug с буквальным `%XX`
  // искался как другой адрес. См. `utilities/slugParam.ts`.
  const slugParam = readSlugParam(slug)
  const url = '/posts/' + slugParam
  const tQuery = Date.now()
  const post = await queryPostBySlug({ slug: slugParam })
  console.log(`[prerender] page query ${Date.now() - tQuery}ms render=${Date.now() - tRender}ms ${slugParam}`)

  if (!post) return <PayloadRedirects url={url} />

  const hero = post.heroImage
  const heroImageId =
    hero && typeof hero === 'object' ? hero.id : typeof hero === 'number' || typeof hero === 'string' ? hero : null
  const heroImageUrl = hero && typeof hero === 'object' ? hero.url ?? null : null

  return (
    <>
      <JsonLd data={articleJsonLd(post, url)} />
      <article className="pt-16 pb-16">
        {/* z-20 поднимает крошки над PostHero (у него -mt-[10.4rem] + relative z-10),
            иначе hero перехватывает клики по ссылкам крошек. overlay — белый текст
            с тенью, читаемо поверх тёмного hero. */}
        <div className="container relative z-20">
          <Breadcrumbs
            variant="overlay"
            items={[
              { href: '/', label: 'Главная' },
              { href: '/posts', label: 'Посты' },
              { label: post.title || slugParam },
            ]}
          />
        </div>
        <HeaderThemeSetter theme="dark" />

        {/* Allows redirects for valid pages too */}
        <PayloadRedirects disableNotFound url={url} />

        {draft && <LivePreviewListener />}

        <PostHero post={post} />

        <PostEditor
          post={{
            id: post.id,
            title: post.title || '',
            content: post.content,
            heroImageId,
            heroImageUrl,
          }}
        />

        <div className="flex flex-col items-center gap-4 pt-8">
          <div className="container">
            <RichText className="max-w-[48rem] mx-auto" data={post.content} enableGutter={false} />
            {post.relatedPosts && post.relatedPosts.length > 0 && (
              <RelatedPosts
                className="mt-12 max-w-[52rem] lg:grid lg:grid-cols-subgrid col-start-1 col-span-3 grid-rows-[2fr]"
                docs={post.relatedPosts.filter((post) => typeof post === 'object')}
              />
            )}
          </div>
        </div>
      </article>
    </>
  )
}

export async function generateMetadata({ params: paramsPromise }: Args): Promise<Metadata> {
  const { slug = '' } = await paramsPromise
  // Тот же slug, что и на странице: значение из параметра маршрута (Next уже
  // декодировал его) — см. `utilities/slugParam.ts`.
  const slugParam = readSlugParam(slug)
  const post = await queryPostBySlug({ slug: slugParam })

  return generateMeta({ doc: post })
}

// Политика вызова: коллекция `posts` и режим предпросмотра Next
// (`draftMode()`). Механизм запроса — в общем модуле.
const queryPostBySlug = makeDocBySlugQuery<Post>({
  collection: 'posts',
  drafts: true,
})
