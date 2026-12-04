import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #1171 — «безопасное обслуживание». Контур Яндекс.Диска:
 * **настройки и ожидание ответа — по одному правилу.**
 *
 * **Что было сломано (четыре находки, у каждой — причина).**
 *
 *   1. **Срок хранения корзины игнорировался админским маршрутом.** Правило было
 *      написано дважды: `payload.config.ts` читал `YANDEX_TRASH_RETENTION_DAYS`
 *      (фоновый таймер), а `server/endpoints/yadisk/list-actions.ts` — держал
 *      **литерал** `10` (плюс дефолт параметра `cleanupYandexTrash` — третья
 *      копия числа). Итог: оператор выставляет «удалять через 30 дней», таймер
 *      чистит по 30 дням, а **открытие корзины в «Менеджере Яндекс.Диска»
 *      удаляет всё старше 10 дней** — то есть маршрут уничтожал файлы раньше,
 *      чем настроено, и разрушающий выбор делался по невидимому правилу.
 *   2. **Корень медиатеки на Диске был разобран в трёх местах**
 *      (`collections/Media.ts`, `app/api/home-carousel/disk-images/route.ts`,
 *      `scripts/migrate-media-to-yandex.ts`) — и копии разошлись в деталях: одна
 *      срезала хвостовой слеш, две — нет, то есть один и тот же env давал
 *      `/media` и `/media/`.
 *   3. **Белый список публичной галереи был написан дважды**
 *      (`app/api/projects/[slug]/yadisk-gallery/route.ts` и
 *      `app/(frontend)/projects/[slug]/gallery/page.tsx`) — правило доступа к
 *      публичной папке Диска, у которого может быть ровно одно место.
 *   4. **Скачивание файла с Диска шло без предела ожидания.** Три места ходили к
 *      Диску «сырым» `fetch` (`app/yadisk-api/preview/route.ts`,
 *      `app/api/home-carousel/disk-images/route.ts`,
 *      `app/api/media/file/[id]/route.ts` — публичный прокси всех картинок
 *      сайта). Зависшее соединение держало HTTP-запрос открытым до системных
 *      дефолтов Node (≈5 минут на заголовки и на тело).
 *
 * Тест проверяет **свойства** («правило одно», «настройку не игнорируем», «предел
 * ожидания есть»), а не «файл существует».
 */

const mocks = vi.hoisted(() => ({
  cleanupYandexTrash: vi.fn(async () => {}),
  listYandexDisk: vi.fn(async () => ({ _embedded: { items: [] } })),
  listYandexDiskFolder: vi.fn(async () => ({ _embedded: { items: [] } })),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  user: { id: 1, roles: ['admin', 'manager'] } as { id: number; roles: string[] } | null,
  find: vi.fn(async () => ({ docs: [] })),
}))

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  createPayloadRequest: vi.fn(async () => ({
    user: mocks.user,
    payload: { find: mocks.find, logger: mocks.logger },
  })),
  getPayload: vi.fn(async () => ({ find: mocks.find, logger: mocks.logger })),
}))

// Клиент Диска подменяем на трёх местах (список/чистка корзины/листинг папки),
// а всё остальное — настоящее: правило разбора настроек должно быть тем же
// самым, что проверяется.
vi.mock('@/server/integrations/yandex-disk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/integrations/yandex-disk')>()
  return {
    ...actual,
    cleanupYandexTrash: mocks.cleanupYandexTrash,
    listYandexDisk: mocks.listYandexDisk,
    listYandexDiskFolder: mocks.listYandexDiskFolder,
  }
})

const SRC = join(__dirname, '..', '..', 'src')
const SCRIPTS = join(__dirname, '..', '..', 'scripts')

const walk = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...walk(full))
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full)
  }
  return found
}

const sourceOf = (path: string) => readFileSync(join(SRC, path), 'utf8')

const SRC_FILES = walk(SRC)
const SCRIPT_FILES = walk(SCRIPTS)

/**
 * Файлы проекта (исходники + скрипты), где переменная env **читается**.
 *
 * Читается она либо прямо (`process.env.X`) либо через канон разбора чисел
 * (`readPositiveIntEnv('X', …)`) — оба способа здесь считаются. Упоминания
 * переменной в комментариях и в описаниях полей админки — не чтение.
 */
const filesDeclaringEnv = (name: string): string[] =>
  [...SRC_FILES, ...SCRIPT_FILES]
    .filter((file) => {
      const source = readFileSync(file, 'utf8')
      return source.includes(`process.env.${name}`) || source.includes(`'${name}'`)
    })
    .map((file) => relativePath(SRC, file).split(/[\\/]/).join('/'))
    .sort()

/** Минимальный «запрос»: маршрутам нужны только `url` и `headers`. */
const fakeRequest = (url: string) =>
  ({ url, headers: new Headers() }) as unknown as Request

const ENV_KEYS = [
  'YANDEX_DISK_MEDIA_PATH',
  'YANDEX_PUBLIC_GALLERY_PREFIX',
  'YANDEX_TRASH_RETENTION_DAYS',
] as const

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  delete process.env.YANDEX_DISK_DOWNLOAD_TIMEOUT_MS
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  mocks.cleanupYandexTrash.mockClear()
  mocks.listYandexDisk.mockClear()
  mocks.listYandexDiskFolder.mockClear()
  mocks.find.mockClear()
  for (const key of ENV_KEYS) delete process.env[key]
  delete process.env.YANDEX_DISK_DOWNLOAD_TIMEOUT_MS
})

// ---------------------------------------------------------------------------
// Ф1. Срок хранения корзины — одно правило, настройка оператора не игнорируется
// ---------------------------------------------------------------------------

describe('Ф1: срок хранения корзины Яндекс.Диска — одно правило', () => {
  it('дефолт прежний (10 дней)', async () => {
    const { yandexTrashRetentionDays } = await import('@/server/integrations/yandex-disk-config')
    expect(yandexTrashRetentionDays()).toBe(10)
  })

  it('настройка оператора читается', async () => {
    process.env.YANDEX_TRASH_RETENTION_DAYS = '30'
    const { yandexTrashRetentionDays } = await import('@/server/integrations/yandex-disk-config')
    expect(yandexTrashRetentionDays()).toBe(30)
  })

  it('мусор в настройке → дефолт, а не «чистить никогда» (NaN в cutoff)', async () => {
    process.env.YANDEX_TRASH_RETENTION_DAYS = 'abc'
    const { yandexTrashRetentionDays } = await import('@/server/integrations/yandex-disk-config')
    const days = yandexTrashRetentionDays()
    expect(days).toBe(10)
    expect(Number.isNaN(days)).toBe(false)
  })

  it('админский маршрут чистит корзину по НАСТРОЙКЕ, а не по литералу 10', async () => {
    process.env.YANDEX_TRASH_RETENTION_DAYS = '30'
    const { handleYadiskGet } = await import('@/server/endpoints/yadisk/list-actions')

    const res = await handleYadiskGet(fakeRequest('http://localhost/api/yadisk?path=/.trash'))

    expect(res.status).toBe(200)
    // Раньше здесь стоял литерал `10` — то есть настройка оператора
    // игнорировалась, и корзина чистилась раньше, чем он настроил.
    expect(mocks.cleanupYandexTrash).toHaveBeenCalledWith('/.trash', 30)
  })

  it('без настройки админский маршрут берёт тот же дефолт, что и таймер', async () => {
    const { handleYadiskGet } = await import('@/server/endpoints/yadisk/list-actions')

    await handleYadiskGet(fakeRequest('http://localhost/api/yadisk?path=/.trash'))

    expect(mocks.cleanupYandexTrash).toHaveBeenCalledWith('/.trash', 10)
  })

  it('переменная окружения читается ровно в одном файле проекта', () => {
    expect(filesDeclaringEnv('YANDEX_TRASH_RETENTION_DAYS')).toEqual([
      'server/integrations/yandex-disk-config.ts',
    ])
  })

  it('таймер и админский маршрут берут срок из общего правила', () => {
    expect(sourceOf('payload.config.ts')).toContain('yandexTrashRetentionDays()')
    expect(sourceOf('server/endpoints/yadisk/list-actions.ts')).toContain(
      'yandexTrashRetentionDays()',
    )
    // Литерал рядом с вызовом чистки больше не живёт.
    expect(sourceOf('server/endpoints/yadisk/list-actions.ts')).not.toMatch(
      /cleanupYandexTrash\('\/\\.trash',\s*10\)/,
    )
    // Дефолт параметра — тоже из общего правила.
    expect(sourceOf('server/integrations/yandex-disk.ts')).toContain(
      'retentionDays = yandexTrashRetentionDays()',
    )
  })
})

// ---------------------------------------------------------------------------
// Ф2. Корень медиатеки на Диске — одно правило
// ---------------------------------------------------------------------------

describe('Ф2: корень медиатеки на Диске разбирается в одном месте', () => {
  it('дефолт прежний (/media)', async () => {
    const { yandexMediaRoot } = await import('@/server/integrations/yandex-disk-config')
    expect(yandexMediaRoot()).toBe('/media')
  })

  it('путь приводится к канону: с ведущим слешем и без хвостового', async () => {
    const { yandexMediaRoot } = await import('@/server/integrations/yandex-disk-config')

    process.env.YANDEX_DISK_MEDIA_PATH = 'media'
    expect(yandexMediaRoot()).toBe('/media')

    process.env.YANDEX_DISK_MEDIA_PATH = '/media/'
    expect(yandexMediaRoot()).toBe('/media')

    process.env.YANDEX_DISK_MEDIA_PATH = ''
    expect(yandexMediaRoot()).toBe('/media')
  })

  it('прежние разборы давали тот же результат (поведение прежнее)', async () => {
    const { yandexMediaRoot } = await import('@/server/integrations/yandex-disk-config')

    // Старая копия в `collections/Media.ts` и в `scripts/migrate-media-to-yandex.ts`.
    const oldParse = (raw: string) => {
      const base = raw.startsWith('/') ? raw : `/${raw}`
      return base.endsWith('/') ? base.slice(0, -1) : base
    }

    for (const value of ['', '/media', 'media', '/media/', '/photo/2026']) {
      process.env.YANDEX_DISK_MEDIA_PATH = value
      expect(yandexMediaRoot()).toBe(oldParse(value || '/media'))
    }
  })

  it('все три потребителя берут корень из общего правила', () => {
    expect(sourceOf('collections/Media.ts')).toContain('yandexMediaRoot()')
    expect(sourceOf('app/api/home-carousel/disk-images/route.ts')).toContain('yandexMediaRoot()')
    expect(readFileSync(join(SCRIPTS, 'migrate-media-to-yandex.ts'), 'utf8')).toContain(
      'yandexMediaRoot()',
    )

    // Локальных разборов больше нет.
    expect(sourceOf('collections/Media.ts')).not.toContain('process.env.YANDEX_DISK_MEDIA_PATH')
    expect(sourceOf('app/api/home-carousel/disk-images/route.ts')).not.toContain(
      'process.env.YANDEX_DISK_MEDIA_PATH',
    )
  })

  it('переменная окружения читается ровно в одном файле проекта', () => {
    expect(filesDeclaringEnv('YANDEX_DISK_MEDIA_PATH')).toEqual([
      'server/integrations/yandex-disk-config.ts',
    ])
  })

  it('маршрут выбора картинки берёт корень из общего правила', async () => {
    const { GET } = await import('@/app/api/home-carousel/disk-images/route')

    const res = await GET(fakeRequest('http://localhost/api/home-carousel/disk-images'))

    expect(res.status).toBe(200)
    // Корневая папка, из которой выбирается картинка, — тот же корень.
    expect(mocks.listYandexDiskFolder).toHaveBeenCalledWith('/media', 0, 200)
  })
})

// ---------------------------------------------------------------------------
// Ф3. Белый список публичной галереи — одно правило
// ---------------------------------------------------------------------------

describe('Ф3: белый список папок публичной галереи — одно правило', () => {
  it('дефолт прежний, со хвостовым слешем (граница папки)', async () => {
    const { yandexPublicGalleryPrefix } = await import('@/server/integrations/yandex-disk-config')
    const prefix = yandexPublicGalleryPrefix()

    expect(prefix).toBe('/public-galleries/')
    // Хвостовой слеш — это и есть граница папки: без него префикс совпал бы и с
    // «/public-galleries-private» (чужая папка).
    expect('/public-galleries-private/x'.startsWith(prefix)).toBe(false)
    expect('/public-galleries/vyatskaya/x'.startsWith(prefix)).toBe(true)
  })

  it('значение оператора используется как есть, но в нижнем регистре', async () => {
    process.env.YANDEX_PUBLIC_GALLERY_PREFIX = '/Public-Galleries/'
    const { yandexPublicGalleryPrefix } = await import('@/server/integrations/yandex-disk-config')
    expect(yandexPublicGalleryPrefix()).toBe('/public-galleries/')
  })

  it('оба потребителя берут белый список из общего правила', () => {
    expect(sourceOf('app/api/projects/[slug]/yadisk-gallery/route.ts')).toContain(
      'yandexPublicGalleryPrefix()',
    )
    expect(sourceOf('app/(frontend)/projects/[slug]/gallery/page.tsx')).toContain(
      'yandexPublicGalleryPrefix()',
    )

    expect(sourceOf('app/api/projects/[slug]/yadisk-gallery/route.ts')).not.toContain(
      'YANDEX_PUBLIC_GALLERY_PREFIX',
    )
    expect(sourceOf('app/(frontend)/projects/[slug]/gallery/page.tsx')).not.toContain(
      'YANDEX_PUBLIC_GALLERY_PREFIX',
    )
  })

  it('переменная окружения читается ровно в одном файле проекта', () => {
    expect(filesDeclaringEnv('YANDEX_PUBLIC_GALLERY_PREFIX')).toEqual([
      'server/integrations/yandex-disk-config.ts',
    ])
  })
})

// ---------------------------------------------------------------------------
// Ф4. Скачивание с Диска — с пределом ожидания ответа
// ---------------------------------------------------------------------------

describe('Ф4: скачивание файла с Диска имеет предел ожидания ответа', () => {
  it('зависшее соединение обрывается по таймауту, а не висит вечно', async () => {
    process.env.YANDEX_DISK_DOWNLOAD_TIMEOUT_MS = '5000'
    const { fetchYandexFile } = await import('@/server/integrations/yandex-disk')

    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            )
          }),
      ),
    )

    const pending = fetchYandexFile('https://cloud-api.yandex.net/file')
    const assertion = expect(pending).rejects.toThrow(/abort/i)

    await vi.advanceTimersByTimeAsync(5000)
    await assertion
  })

  it('после начала ответа тело не обрывается по таймауту', async () => {
    process.env.YANDEX_DISK_DOWNLOAD_TIMEOUT_MS = '5000'
    const { fetchYandexFile } = await import('@/server/integrations/yandex-disk')

    vi.useFakeTimers()
    let capturedSignal: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined
        return new Response('body', { status: 200 })
      }),
    )

    const res = await fetchYandexFile('https://cloud-api.yandex.net/file')
    expect(res.status).toBe(200)

    // Файл большой и линия медленная — обрезать передачу по времени нельзя.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(capturedSignal?.aborted).toBe(false)
    expect(await res.text()).toBe('body')
  })

  it('свойства успешного пути прежние: адрес и метод те же', async () => {
    const { fetchYandexFile } = await import('@/server/integrations/yandex-disk')

    const fetchSpy = vi.fn(async () => new Response('x', { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)

    await fetchYandexFile('https://cloud-api.yandex.net/file?a=1')

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://cloud-api.yandex.net/file?a=1')
    // Заголовок авторизации к presigned-ссылке не подставляется (как и раньше).
    expect((init.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined()
  })

  it('три места скачивания берут общий клиент, а не сырой fetch', () => {
    for (const path of [
      'app/yadisk-api/preview/route.ts',
      'app/api/home-carousel/disk-images/route.ts',
      'app/api/media/file/[id]/route.ts',
    ]) {
      const source = sourceOf(path)
      expect(source).toContain('fetchYandexFile(')
      expect(source).not.toMatch(/await fetch\(download/)
    }
  })
})
