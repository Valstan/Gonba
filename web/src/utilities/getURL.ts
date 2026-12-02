import canUseDOM from './canUseDOM'
import { getServerSideURL as readServerSideURL, withScheme } from './siteFacts.cjs'

/**
 * Базовый адрес сайта.
 *
 * Само правило живёт в `utilities/siteFacts.cjs` — там же, где его читает и
 * сборочный конфиг `next-sitemap.config.cjs`. Раньше адрес выводился здесь и
 * ещё в трёх картах сайта, и ещё в сборочном конфиге, причём по-разному:
 * у карт и у конфига запасной адрес был `https://example.com` — **чужим
 * доменом**, — а здесь `http://localhost:3000`. Одна копия правила вместо
 * четырёх.
 */
export const getServerSideURL = () => readServerSideURL()

/**
 * Адрес сайта со стороны клиента.
 *
 * В браузере берётся из `window.location`; на сервере — из env. Ветка Vercel
 * пользуется тем же правилом схемы, что и канон (см. `withScheme`).
 */
export const getClientSideURL = () => {
  if (canUseDOM) {
    const protocol = window.location.protocol
    const domain = window.location.hostname
    const port = window.location.port

    return `${protocol}//${domain}${port ? `:${port}` : ''}`
  }

  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return withScheme(process.env.VERCEL_PROJECT_PRODUCTION_URL)
  }

  return process.env.NEXT_PUBLIC_SERVER_URL || ''
}
