import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #907 — «безопасное обслуживание». Адрес редиректа должен быть
 * адресом **цели**, а не мусором.
 *
 * **Что было сломано.** `components/PayloadRedirects/index.tsx` собирал адрес
 * редиректа строкой (`/` + slug цели) и **не проверял, разрешилась ли цель**.
 * Неразрешённая цель — обычное состояние, а не редкий край:
 *
 *   - цель удалили;
 *   - цель сняли с публикации: `pages`/`posts` читаются как
 *     `authenticatedOrPublished`, поэтому анонимному посетителю черновик **не
 *     заполняется** (в заполненной связи `value` = `null`).
 *
 * В обоих случаях адрес получался **мусорным** — `/undefined` для страницы и
 * `/posts/undefined` для записи: посетителя уводило на несуществующую страницу
 * вместо честного 404 на исходном адресе.
 *
 * Файл проверяет поведение компонента: `redirect`/`notFound` замоканы так же,
 * как в Next — бросают служебное исключение (в Next `redirect()` прерывает
 * выполнение, дальше кода не выполняется).
 */

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`)
  }),
  notFound: vi.fn(() => {
    throw new Error('NOT_FOUND')
  }),
  documentById: vi.fn(async () => ({ slug: 'from-id' })),
  redirects: [] as unknown[],
}))

vi.mock('next/navigation', () => ({
  redirect: mocks.redirect,
  notFound: mocks.notFound,
}))

vi.mock('@/utilities/getRedirects', () => ({
  getCachedRedirects: () => async () => mocks.redirects,
}))

vi.mock('@/utilities/getDocument', () => ({
  getCachedDocumentByID: () => async () => mocks.documentById(),
}))

import { PayloadRedirects } from '@/components/PayloadRedirects'

const call = async (url: string, disableNotFound?: boolean) => {
  try {
    await (
      PayloadRedirects as unknown as (props: {
        url: string
        disableNotFound?: boolean
      }) => Promise<unknown>
    )({ url, disableNotFound })
  } catch {
    // `redirect()` и `notFound()` в Next бросают служебное исключение — моделируем
    // то же самое, иначе компонент «доехал» бы дальше, чем на самом деле.
  }
}

const referenceRedirect = (relationTo: 'pages' | 'posts', value: unknown, from = '/old') => ({
  from,
  to: { type: 'reference', reference: { relationTo, value } },
})

beforeEach(() => {
  mocks.redirect.mockClear()
  mocks.notFound.mockClear()
  mocks.documentById.mockClear()
  mocks.redirects = []
})

describe('#907 — редирект ведёт на адрес цели', () => {
  it('цель-запись со своим slug → редирект на /posts/<slug>', async () => {
    mocks.redirects = [referenceRedirect('posts', { id: 3, slug: 'new-slug' })]

    await call('/old')

    expect(mocks.redirect).toHaveBeenCalledWith('/posts/new-slug')
    expect(mocks.notFound).not.toHaveBeenCalled()
  })

  it('цель-страница со своим slug → редирект на /<slug>', async () => {
    mocks.redirects = [referenceRedirect('pages', { id: 5, slug: 'about' })]

    await call('/old')

    expect(mocks.redirect).toHaveBeenCalledWith('/about')
    expect(mocks.notFound).not.toHaveBeenCalled()
  })

  it('цель со строковым id читается по id и ведёт на её адрес', async () => {
    mocks.redirects = [referenceRedirect('posts', '42')]

    await call('/old')

    expect(mocks.documentById).toHaveBeenCalled()
    expect(mocks.redirect).toHaveBeenCalledWith('/posts/from-id')
  })

  it('свой адрес (to.url) — как было', async () => {
    mocks.redirects = [{ from: '/old', to: { type: 'custom', url: 'https://example.org/new' } }]

    await call('/old')

    expect(mocks.redirect).toHaveBeenCalledWith('https://example.org/new')
  })

  it('нет редиректа для адреса → 404', async () => {
    mocks.redirects = [referenceRedirect('posts', { id: 3, slug: 'new-slug' }, '/other')]

    await call('/old')

    expect(mocks.redirect).not.toHaveBeenCalled()
    expect(mocks.notFound).toHaveBeenCalled()
  })
})

describe('#907 — неразрешённая цель не отправляет на мусорный адрес', () => {
  it('цель удалена (связь пустая) → 404, а не редирект на /undefined', async () => {
    mocks.redirects = [referenceRedirect('posts', null)]

    await call('/old')

    expect(mocks.redirect).not.toHaveBeenCalled()
    expect(mocks.notFound).toHaveBeenCalled()
  })

  it('цель без slug → 404, а не редирект на пустой адрес', async () => {
    mocks.redirects = [referenceRedirect('pages', { id: 5 })]

    await call('/old')

    expect(mocks.redirect).not.toHaveBeenCalled()
    expect(mocks.notFound).toHaveBeenCalled()
  })

  it('disableNotFound → тишина вместо 404 (как было)', async () => {
    mocks.redirects = [referenceRedirect('posts', null)]

    await call('/old', true)

    expect(mocks.redirect).not.toHaveBeenCalled()
    expect(mocks.notFound).not.toHaveBeenCalled()
  })
})
