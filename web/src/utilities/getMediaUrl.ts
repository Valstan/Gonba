import { getClientSideURL } from '@/utilities/getURL'

/**
 * Processes media resource URL to ensure proper formatting
 * @param url The original URL from the resource
 * @param cacheTag Optional cache tag to append to the URL
 * @returns Properly formatted URL with cache tag if provided
 */
export const getMediaUrl = (url: string | null | undefined, cacheTag?: string | null): string => {
  if (!url) return ''

  if (cacheTag && cacheTag !== '') {
    cacheTag = encodeURIComponent(cacheTag)
  }

  // Check if URL already has http/https protocol
  if (url.startsWith('http://') || url.startsWith('https://')) {
    if (!cacheTag) return url
    const separator = url.includes('?') ? '&' : '?'
    return `${url}${separator}v=${cacheTag}`
  }

  // Otherwise prepend client-side URL
  const baseUrl = getClientSideURL()
  // Разделитель — тот же, что и у абсолютного URL: если в относительном уже есть
  // query, `?v=` склеился бы с последним параметром (`/p?x=1?v=tag` — значение
  // `x` становилось «1?v=tag», и cache-bust не работал).
  const separator = url.includes('?') ? '&' : '?'
  return cacheTag ? `${baseUrl}${url}${separator}v=${cacheTag}` : `${baseUrl}${url}`
}
