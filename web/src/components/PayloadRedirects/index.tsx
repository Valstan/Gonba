import type React from 'react'
import type { Page, Post } from '@/payload-types'

import { getCachedDocumentByID } from '@/utilities/getDocument'
import { getCachedRedirects } from '@/utilities/getRedirects'
import { notFound, redirect } from 'next/navigation'

interface Props {
  disableNotFound?: boolean
  url: string
}

/* This component helps us with SSR based dynamic redirects */
export const PayloadRedirects: React.FC<Props> = async ({ disableNotFound, url }) => {
  const redirects = await getCachedRedirects()()

  const redirectItem = redirects.find((redirect) => redirect.from === url)

  if (redirectItem) {
    if (redirectItem.to?.url) {
      redirect(redirectItem.to.url)
    }

    const reference = redirectItem.to?.reference

    if (reference) {
      const relationTo = reference.relationTo
      const value = reference.value

      // Адрес цели. Связь приходит **заполненной** (`depth: 1` в
      // `utilities/getRedirects.ts`), то есть это снимок цели — её slug.
      let slug: string | null | undefined = null
      if (typeof value === 'string') {
        // Строковые id (схема, где id — строка): документ читаем по id.
        const document = (await getCachedDocumentByID(relationTo, value)()) as Page | Post
        slug = document?.slug
      } else if (value && typeof value === 'object') {
        slug = value.slug
      }

      /**
       * **Цель не разрешилась ⇒ редиректить не на что.**
       *
       * Раньше адрес собирался строкой (`/` + slug), и при неразрешённой цели
       * получался **мусорный адрес**: `/undefined` для страницы и `/posts/undefined`
       * для записи. То есть посетителя уводило на несуществующую страницу вместо
       * честного 404 на исходном адресе.
       *
       * Неразрешённая цель — это не «редкий край», а обычное состояние: цель
       * удалена, или снята с публикации (для анонимного посетителя черновик
       * **не заполняется**: `pages`/`posts` читаются как `authenticatedOrPublished`).
       */
      if (slug) {
        const prefix = relationTo !== 'pages' ? `/${relationTo}` : ''
        redirect(`${prefix}/${slug}`)
      }
    }
  }

  if (disableNotFound) return null

  notFound()
}
