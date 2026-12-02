import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Общие хуки ревалидации — раньше пять почти одинаковых копий
 * (Header / Footer / Posts / Pages / Projects), и правило «когда сбрасывать старый
 * путь» у Posts/Pages и у Projects было разным (снятие с публикации против смены
 * slug). Расхождение намеренно сохранено и зафиксировано тестами ниже.
 */

const mocks = vi.hoisted(() => ({
  path: vi.fn(),
  tag: vi.fn(),
  log: vi.fn(),
}))

vi.mock('@/utilities/safeRevalidate', () => ({
  safeRevalidatePath: mocks.path,
  safeRevalidateTag: mocks.tag,
}))

import {
  makeCollectionAfterChangeHook,
  makeCollectionAfterDeleteHook,
  makeGlobalRevalidateHook,
} from '@/utilities/revalidateHooks'

type Doc = { id: number; slug?: string | null; _status?: string | null }

const makeReq = (context: Record<string, unknown> = {}) => ({
  payload: { logger: { info: mocks.log } },
  context,
})

const callHook = (hook: unknown, args: Record<string, unknown>) =>
  (hook as (a: never) => unknown)(args as never)

beforeEach(() => {
  mocks.path.mockClear()
  mocks.tag.mockClear()
  mocks.log.mockClear()
})

describe('глобалы', () => {
  it('сбрасывает свой тег и пишет в лог', () => {
    const hook = makeGlobalRevalidateHook('global_header', 'header')
    callHook(hook, { doc: { id: 'header' }, req: makeReq() })

    expect(mocks.tag).toHaveBeenCalledWith('global_header')
    expect(mocks.path).not.toHaveBeenCalled()
    expect(mocks.log).toHaveBeenCalledWith('Revalidating header')
  })

  it('context.disableRevalidate → ничего не сбрасываем', () => {
    const hook = makeGlobalRevalidateHook('global_footer', 'footer')
    callHook(hook, { doc: { id: 'footer' }, req: makeReq({ disableRevalidate: true }) })

    expect(mocks.tag).not.toHaveBeenCalled()
    expect(mocks.log).not.toHaveBeenCalled()
  })
})

describe('коллекции: опубликованный документ', () => {
  const spec = {
    label: 'post',
    collection: 'posts',
    paths: (slug: string | null | undefined) => [`/posts/${slug}`],
    sitemapTag: 'posts-sitemap',
    oldPaths: ({ doc, previousDoc }: { doc: Doc; previousDoc: Doc | undefined }) =>
      previousDoc?._status === 'published' && doc._status !== 'published'
        ? [`/posts/${previousDoc.slug}`]
        : null,
    logOldPaths: true,
  }

  it('путь документа + тег sitemap', () => {
    const hook = makeCollectionAfterChangeHook<Doc>(spec)
    callHook(hook, {
      doc: { slug: 'hello', _status: 'published' },
      previousDoc: { slug: 'hello', _status: 'draft' },
      req: makeReq(),
    })

    expect(mocks.path).toHaveBeenCalledWith('/posts/hello')
    expect(mocks.tag).toHaveBeenCalledWith('posts-sitemap')
  })

  it('черновик не трогает кэш', () => {
    const hook = makeCollectionAfterChangeHook<Doc>(spec)
    callHook(hook, {
      doc: { slug: 'hello', _status: 'draft' },
      previousDoc: { slug: 'hello', _status: 'draft' },
      req: makeReq(),
    })

    expect(mocks.path).not.toHaveBeenCalled()
    expect(mocks.tag).not.toHaveBeenCalled()
  })

  it('снятие с публикации → сбрасывается СТАРЫЙ путь', () => {
    const hook = makeCollectionAfterChangeHook<Doc>(spec)
    callHook(hook, {
      doc: { slug: 'hello', _status: 'draft' },
      previousDoc: { slug: 'hello', _status: 'published' },
      req: makeReq(),
    })

    expect(mocks.path).toHaveBeenCalledWith('/posts/hello')
    expect(mocks.tag).toHaveBeenCalledWith('posts-sitemap')
    expect(mocks.log).toHaveBeenCalledWith('Revalidating old post at path: /posts/hello')
  })

  it('context.disableRevalidate → ничего не сбрасываем', () => {
    const hook = makeCollectionAfterChangeHook<Doc>(spec)
    callHook(hook, {
      doc: { slug: 'hello', _status: 'published' },
      previousDoc: { slug: 'hello', _status: 'draft' },
      req: makeReq({ disableRevalidate: true }),
    })

    expect(mocks.path).not.toHaveBeenCalled()
    expect(mocks.tag).not.toHaveBeenCalled()
  })

  it('после удаления — путь документа + тег sitemap', () => {
    const hook = makeCollectionAfterDeleteHook<Doc>(spec)
    callHook(hook, { doc: { slug: 'hello' }, req: makeReq() })

    expect(mocks.path).toHaveBeenCalledWith('/posts/hello')
    expect(mocks.tag).toHaveBeenCalledWith('posts-sitemap')
  })
})

describe('коллекции: правило проектов (смена slug, а не снятие с публикации)', () => {
  const spec = {
    label: 'project',
    collection: 'projects',
    paths: (slug: string | null | undefined) => (slug ? [`/projects/${slug}`, `/projects/${slug}/gallery`] : []),
    oldPaths: ({ doc, previousDoc }: { doc: Doc; previousDoc: Doc | undefined }) =>
      previousDoc?.slug && previousDoc.slug !== doc.slug ? spec.paths(previousDoc.slug) : null,
    logOldPaths: false,
  }

  it('смена slug → сбрасываются оба старых пути (проект и галерея)', () => {
    const hook = makeCollectionAfterChangeHook<Doc>(spec)
    callHook(hook, {
      doc: { slug: 'new', _status: 'published' },
      previousDoc: { slug: 'old', _status: 'published' },
      req: makeReq(),
    })

    expect(mocks.path).toHaveBeenCalledWith('/projects/old')
    expect(mocks.path).toHaveBeenCalledWith('/projects/old/gallery')
  })

  it('снятие с публикации при том же slug → старый путь НЕ сбрасывается (правило проектов)', () => {
    const hook = makeCollectionAfterChangeHook<Doc>(spec)
    callHook(hook, {
      doc: { slug: 'same', _status: 'draft' },
      previousDoc: { slug: 'same', _status: 'published' },
      req: makeReq(),
    })

    expect(mocks.path).not.toHaveBeenCalled()
  })

  it('старый путь проекта сбрасывается молча (без записи в лог) — как было', () => {
    const hook = makeCollectionAfterChangeHook<Doc>(spec)
    callHook(hook, {
      doc: { slug: 'new', _status: 'published' },
      previousDoc: { slug: 'old', _status: 'published' },
      req: makeReq(),
    })

    expect(mocks.log).not.toHaveBeenCalledWith('Revalidating old project at path: /projects/old')
  })
})
