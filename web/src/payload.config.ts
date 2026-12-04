import { postgresAdapter } from '@payloadcms/db-postgres'
import sharp from 'sharp'
import path from 'path'
import { buildConfig, PayloadRequest } from 'payload'
import { fileURLToPath } from 'url'

import { Bookings } from './collections/Bookings'
import { Categories } from './collections/Categories'
import { Events } from './collections/Events'
import { Media } from './collections/Media'
import { Pages } from './collections/Pages'
import { Posts } from './collections/Posts'
import { Products } from './collections/Products'
import { Projects } from './collections/Projects'
import { Orders } from './collections/Orders'
import { Services } from './collections/Services'
import { Users } from './collections/Users'
// «Народная лента» (UGC, этап 1 sabantuy-borrowings)
import { ContentReports } from './collections/ContentReports'
import { SubmissionComments } from './collections/SubmissionComments'
import { SubmissionReactions } from './collections/SubmissionReactions'
import { SubmissionViews } from './collections/SubmissionViews'
import { Submissions } from './collections/Submissions'
import { VkImportQueue } from './collections/VkImportQueue'
import { VkAutoSync } from './collections/VkAutoSync'
import { Messages } from './collections/Messages'
import { Footer } from './Footer/config'
import { Header } from './Header/config'
import { HomeCarousel } from './HomeCarousel/config'
import { VkAutoSyncSettings } from './globals/VkAutoSyncSettings/config'
import { VkEditorialRules } from './globals/VkEditorialRules/config'
import { plugins } from './plugins'
import { defaultLexical } from '@/fields/defaultLexical'
import { translations } from '@payloadcms/translations/all'
import { getServerSideURL } from './utilities/getURL'
import { readPositiveIntEnv } from './utilities/env'
import { hasAnyRole } from './server/auth/roles'
import { cleanupYandexTrash, YANDEX_DISK_TOKEN_MISSING } from './server/integrations/yandex-disk'
import { yandexTrashRetentionDays } from './server/integrations/yandex-disk-config'
import { syncAllVkSources } from './server/integrations/vk-auto-sync'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)
// Числа конфигурации — через канон разбора чисел из env (`utilities/env.ts`).
// Раньше стояло `Number(process.env.X || D)`: мусор в переменной превращался в
// `NaN` и проходил насквозь. Для этих двух мест отказ был не «не работает», а
// «работает наоборот»:
//   - `NaN` в сроке хранения → `cutoff = NaN` → `Date.now() < NaN` всегда false
//     → корзина Я.Диска **не чистится никогда** (таймер ходит, а удалять нечего);
//   - `NaN` в интервале → `setInterval(fn, NaN)` → таймер срабатывает **каждую
//     миллисекунду** (замер: 3 тика за 59 мс) → запросы к Я.Диску пачкой.
//
// Срок хранения корзины живёт в общем модуле (`server/integrations/
// yandex-disk-config.ts`), а не здесь: раньше правило было написано дважды, и
// админский маршрут («Менеджер Яндекс.Диска») держал **литерал** `10` — то есть
// настройку оператора он игнорировал, а фоновый таймер её соблюдал. Теперь оба
// берут одно и то же значение.
const TRASH_RETENTION_DAYS = yandexTrashRetentionDays()
const TRASH_CLEANUP_INTERVAL_MS = readPositiveIntEnv(
  'YANDEX_TRASH_CLEANUP_INTERVAL_MS',
  6 * 60 * 60 * 1000,
)

export default buildConfig({
  onInit: async (payload) => {
    const globalKey = '__yadiskTrashInterval'
    if ((globalThis as Record<string, unknown>)[globalKey]) return

    if (!process.env.YANDEX_DISK_TOKEN) {
      // Текст отказа «токен не задан» — из клиента Диска (объявлен в одном
      // месте проекта), чтобы сообщение в логе и сообщение клиента совпадали.
      payload.logger.info(`Yandex trash cleanup is disabled: ${YANDEX_DISK_TOKEN_MISSING}`)
      return
    }

    const runCleanup = async () => {
      try {
        await cleanupYandexTrash('/.trash', TRASH_RETENTION_DAYS, {
          onItemError: ({ code, message, path, status }) => {
            payload.logger.warn(
              `Yandex trash cleanup skipped item: path=${path}, status=${status ?? 'unknown'}, code=${code ?? 'unknown'}, error=${message}`,
            )
          },
        })
      } catch (error) {
        payload.logger.error(`Yandex trash cleanup failed: ${(error as Error).message}`)
      }
    }

    // Do not block app start with network cleanup.
    setTimeout(() => {
      void runCleanup()
    }, 0)
    const interval = setInterval(runCleanup, TRASH_CLEANUP_INTERVAL_MS)
    ;(globalThis as Record<string, unknown>)[globalKey] = interval
  },
  admin: {
    components: {
      // The `BeforeLogin` component renders a message that you see while logging into your admin panel.
      // Feel free to delete this at any time. Simply remove the line below.
      beforeLogin: ['@/components/BeforeLogin'],
      // The `BeforeDashboard` component renders the 'welcome' block that you see after logging into your admin panel.
      // Feel free to delete this at any time. Simply remove the line below.
      beforeDashboard: ['@/components/BeforeDashboard'],
      // Быстрые ссылки в шапке админки (dropdown), видны на всех маршрутах.
      // Список ссылок задаётся в самом компоненте — расширять там.
      actions: ['@/components/AdminQuickLinks'],
      graphics: {
        Icon: '@/components/AdminIcon',
        Logo: '@/components/AdminLogo',
      },
      // Кастомные admin views (URL /admin/<path>) — Payload оборачивает их
      // в DefaultTemplate, поэтому sidebar/AppHeader видны на этих маршрутах.
      views: {
        yadisk: {
          Component: '@/components/YandexDiskView',
          path: '/yadisk',
        },
      },
    },
    importMap: {
      baseDir: path.resolve(dirname),
    },
    user: Users.slug,
    livePreview: {
      breakpoints: [
        {
          label: 'Телефон',
          name: 'mobile',
          width: 375,
          height: 667,
        },
        {
          label: 'Планшет',
          name: 'tablet',
          width: 768,
          height: 1024,
        },
        {
          label: 'Компьютер',
          name: 'desktop',
          width: 1440,
          height: 900,
        },
      ],
    },
  },
  // This config helps us configure global or default features that the other editors can inherit
  editor: defaultLexical,
  db: postgresAdapter({
    pool: {
      connectionString: process.env.DATABASE_URL || '',
    },
    push: true,
  }),
  collections: [
    Pages,
    Posts,
    Projects,
    Events,
    Services,
    Products,
    Orders,
    Bookings,
    VkImportQueue,
    VkAutoSync,
    Messages,
    Media,
    Categories,
    Users,
    Submissions,
    SubmissionComments,
    SubmissionReactions,
    SubmissionViews,
    ContentReports,
  ],
  cors: [getServerSideURL()].filter(Boolean),
  globals: [Header, Footer, HomeCarousel, VkAutoSyncSettings, VkEditorialRules],
  plugins,
  secret: process.env.PAYLOAD_SECRET,
  sharp,
  i18n: {
    fallbackLanguage: 'ru',
    supportedLanguages: {
      ru: translations.ru,
    },
  },
  typescript: {
    outputFile: path.resolve(dirname, 'payload-types.ts'),
  },
  jobs: {
    access: {
      run: ({ req }: { req: PayloadRequest }): boolean => {
        // Admin-роли могут запускать jobs через админку; рядовой logged-in
        // пользователь — нет (раньше `if (req.user) return true` пускал всех).
        if (hasAnyRole(req.user, ['admin', 'editor', 'manager'])) return true

        const secret = process.env.CRON_SECRET
        if (!secret) return false

        // If there is no logged in user, then check
        // for the Vercel Cron secret to be present as an
        // Authorization header:
        const authHeader = req.headers.get('authorization')
        return authHeader === `Bearer ${secret}`
      },
    },
    tasks: [
      {
        slug: 'vkAutoSync',
        handler: async (args) => {
          const payload = (args as { req?: PayloadRequest }).req?.payload
          if (!payload) {
            return {
              output: {
                success: false,
                reason: 'Payload request context is unavailable',
              },
            }
          }

          const results = await syncAllVkSources(payload)
          const imported = results.filter((r) => r.newPostId).length
          payload.logger.info(`VK Auto-Sync: ${results.length} sources checked, ${imported} posts imported`)
          return {
            output: {
              success: true,
              total: results.length,
              imported,
              results,
            },
          }
        },
      },
    ],
  },
})
