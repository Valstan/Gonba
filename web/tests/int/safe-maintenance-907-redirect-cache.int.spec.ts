import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #907 — «безопасное обслуживание». Кэш списка редиректов не
 * должен жить дольше правды.
 *
 * **Что было сломано.** Список редиректов кэшируется через `unstable_cache` с
 * тегом `redirects` и **без `revalidate`** — то есть запись живёт до
 * инвалидации по тегу (в Next 16 это год). Сбрасывали этот тег два места:
 *
 *   - хук самой коллекции `redirects` (`hooks/revalidateRedirects.ts`) — и
 *     **только** на изменение, но не на удаление;
 *   - больше — никто.
 *
 * А кэш хранит **заполненную** связь (`depth: 1` в `utilities/getRedirects.ts`),
 * то есть **снимок цели** — её slug. Отсюда два настоящих дефекта:
 *
 *   1. **Переименовали страницу/запись — редирект остался на старом адресе.**
 *      Список редиректов не перечитывался (его тег никто не сбрасывал), а в
 *      нём лежал старый slug цели. Посетитель уходил в 404 — молча: ни ошибки,
 *      ни предупреждения в логах.
 *   2. **Удалённый редирект продолжал работать** (удаление тег не сбрасывало).
 *
 * Плюс третий, того же класса: личный тег кэша документа
 * (`${collection}_${id}` в `utilities/getDocument.ts`) **не сбрасывал никто** —
 * запись переживала изменение документа.
 *
 * Файл **намеренно НЕ импортирует новых модулей** — только настоящие хуки
 * коллекций. Поэтому на старом коде он падает **по утверждению** («ожидался
 * вызов с 'redirects'»), а не «модуль не найден»: видно ровно то, что сломано.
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

import { revalidatePage, revalidateDelete as revalidatePageDelete } from '@/collections/Pages/hooks/revalidatePage'
import { revalidatePost, revalidateDelete as revalidatePostDelete } from '@/collections/Posts/hooks/revalidatePost'
import {
  revalidateProject,
  revalidateProjectDelete,
} from '@/collections/Projects/hooks/revalidateProject'
import * as redirectHooks from '@/hooks/revalidateRedirects'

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

describe('#907 — изменение цели сбрасывает кэш списка редиректов', () => {
  it('публикация страницы сбрасывает тег редиректов', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about', _status: 'published' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })

  it('смена slug страницы сбрасывает тег редиректов (редирект ведёт на новый адрес)', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about-us', _status: 'published' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'published' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })

  it('смена slug записи сбрасывает тег редиректов', () => {
    callHook(revalidatePost, {
      doc: { id: 9, slug: 'new-post', _status: 'published' } satisfies Doc,
      previousDoc: { id: 9, slug: 'old-post', _status: 'published' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })

  it('снятие с публикации сбрасывает тег — цель больше не видна, редирект в никуда', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'published' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })

  it('черновик, который никогда не был опубликован, публичную правду не меняет', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).not.toHaveBeenCalledWith('redirects')
    expect(mocks.tag).not.toHaveBeenCalledWith('pages_7')
  })

  it('удаление страницы сбрасывает тег редиректов (цели больше нет — редирект в никуда)', () => {
    callHook(revalidatePageDelete, {
      doc: { id: 7, slug: 'about' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })

  it('удаление записи сбрасывает тег редиректов', () => {
    callHook(revalidatePostDelete, {
      doc: { id: 9, slug: 'post' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })

  it('проект — не цель редиректа, его правка кэш редиректов не трогает', () => {
    callHook(revalidateProject, {
      doc: { id: 3, slug: 'eco-hotel', _status: 'published' } satisfies Doc,
      previousDoc: { id: 3, slug: 'eco-hotel', _status: 'draft' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).not.toHaveBeenCalledWith('redirects')
  })

  it('удаление проекта кэш редиректов не трогает', () => {
    callHook(revalidateProjectDelete, {
      doc: { id: 3, slug: 'eco-hotel' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).not.toHaveBeenCalledWith('redirects')
  })
})

describe('#907 — удаление редиректа сбрасывает кэш списка редиректов', () => {
  it('хук удаления редиректа есть', () => {
    expect(typeof redirectHooks.revalidateRedirectsDelete).toBe('function')
  })

  it('удаление редиректа сбрасывает тег редиректов', () => {
    callHook(redirectHooks.revalidateRedirectsDelete, {
      doc: { id: 4, from: '/old' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })

  it('изменение редиректа сбрасывает тег редиректов (как было)', () => {
    callHook(redirectHooks.revalidateRedirects, {
      doc: { id: 4, from: '/old' },
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('redirects')
  })
})

describe('#907 — изменение документа сбрасывает его личный тег кэша', () => {
  it('страница сбрасывает свой тег кэша', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about', _status: 'published' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('pages_7')
  })

  it('запись сбрасывает свой тег кэша', () => {
    callHook(revalidatePost, {
      doc: { id: 9, slug: 'post', _status: 'published' } satisfies Doc,
      previousDoc: { id: 9, slug: 'post', _status: 'draft' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('posts_9')
  })

  it('удаление документа сбрасывает его личный тег кэша', () => {
    callHook(revalidatePageDelete, {
      doc: { id: 7, slug: 'about' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('pages_7')
  })
})

describe('#907 — регрессии нет', () => {
  it('context.disableRevalidate → ничего не сбрасываем', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about', _status: 'published' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      req: makeReq({ disableRevalidate: true }),
    })

    expect(mocks.tag).not.toHaveBeenCalled()
    expect(mocks.path).not.toHaveBeenCalled()
  })

  it('путь документа по-прежнему сбрасывается', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about', _status: 'published' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.path).toHaveBeenCalledWith('/about')
  })

  it('тег карты страниц по-прежнему сбрасывается', () => {
    callHook(revalidatePage, {
      doc: { id: 7, slug: 'about', _status: 'published' } satisfies Doc,
      previousDoc: { id: 7, slug: 'about', _status: 'draft' } satisfies Doc,
      req: makeReq(),
    })

    expect(mocks.tag).toHaveBeenCalledWith('pages-sitemap')
  })
})
