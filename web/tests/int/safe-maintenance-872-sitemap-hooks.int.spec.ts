import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #872 — «безопасное обслуживание». Карта проектов перестаёт
 * быть замороженной.
 *
 * **Этот файл намеренно НЕ импортирует новых модулей** — только настоящий хук
 * ревалидации проектов. Поэтому на старом коде он падает **по утверждению**
 * («тег карты не сброшен»), а не «модуль не найден»: видно ровно то, что
 * сломано.
 *
 * **Что было сломано.** Карта `/projects-sitemap.xml` кэшируется через
 * `unstable_cache` с тегом `projects-sitemap` и без `revalidate` — запись в
 * кэше живёт до инвалидации по тегу. Тег этот сбрасывали хуки записей и
 * страниц, а **проектов — никто**: в `spec` проекта не было `sitemapTag`, и
 * расхождение затем закрепилось комментарием в общем ядре хуков («у Projects —
 * нет»). Итог был молчаливым: карта проектов не менялась с момента первого
 * запроса — новый проект в неё не попадал (поисковик о нём не узнавал), а
 * удалённый или снятый с публикации — оставался в карте навсегда.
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
  revalidateProject,
  revalidateProjectDelete,
} from '@/collections/Projects/hooks/revalidateProject'
import { revalidatePost } from '@/collections/Posts/hooks/revalidatePost'
import { revalidatePage } from '@/collections/Pages/hooks/revalidatePage'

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

describe('#872 — карта проектов не замирает', () => {
  it('публикация проекта сбрасывает тег карты проектов', () => {
    callHook(revalidateProject, {
      doc: { id: 1, slug: 'eco-hotel', _status: 'published' },
      previousDoc: { id: 1, slug: 'eco-hotel', _status: 'draft' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('projects-sitemap')
  })

  it('снятие проекта с публикации тоже сбрасывает тег — проект уходит из карты', () => {
    callHook(revalidateProject, {
      doc: { id: 1, slug: 'eco-hotel', _status: 'draft' },
      previousDoc: { id: 1, slug: 'eco-hotel', _status: 'published' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('projects-sitemap')
  })

  it('удаление проекта сбрасывает тег', () => {
    callHook(revalidateProjectDelete, {
      doc: { id: 1, slug: 'eco-hotel' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('projects-sitemap')
  })

  it('черновик, который никогда не был опубликован, кэш карты не трогает', () => {
    callHook(revalidateProject, {
      doc: { id: 1, slug: 'eco-hotel', _status: 'draft' },
      previousDoc: { id: 1, slug: 'eco-hotel', _status: 'draft' },
      req: makeReq(),
    })

    expect(mocks.tag).not.toHaveBeenCalled()
  })

  it('context.disableRevalidate → ничего не сбрасываем', () => {
    callHook(revalidateProject, {
      doc: { id: 1, slug: 'eco-hotel', _status: 'published' },
      previousDoc: { id: 1, slug: 'eco-hotel', _status: 'draft' },
      req: makeReq({ disableRevalidate: true }),
    })

    expect(mocks.tag).not.toHaveBeenCalled()
  })

  it('смена slug проекта сбрасывает тег (новый адрес в карте)', () => {
    callHook(revalidateProject, {
      doc: { id: 1, slug: 'new-slug', _status: 'published' },
      previousDoc: { id: 1, slug: 'old-slug', _status: 'published' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('projects-sitemap')
  })
})

describe('#872 — записи и страницы не сломались', () => {
  it('публикация записи сбрасывает тег карты записей', () => {
    callHook(revalidatePost, {
      doc: { id: 1, slug: 'post', _status: 'published' },
      previousDoc: { id: 1, slug: 'post', _status: 'draft' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('posts-sitemap')
  })

  it('публикация страницы сбрасывает тег карты страниц', () => {
    callHook(revalidatePage, {
      doc: { id: 1, slug: 'home', _status: 'published' },
      previousDoc: { id: 1, slug: 'home', _status: 'draft' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('pages-sitemap')
  })
})
