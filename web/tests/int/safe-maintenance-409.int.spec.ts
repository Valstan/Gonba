import fs from 'fs/promises'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #409 — «безопасное обслуживание».
 *
 * Здесь закреплены три вещи:
 *   - повтор запроса к Яндекс.Диску берёт СВЕЖЕЕ тело (файловый поток нельзя
 *     переиграть) и закрывает поток неудачной попытки;
 *   - нормализация пути Яндекс.Диска — одна реализация на проект, и она ведёт
 *     себя ровно как шесть копий, из которых собрана;
 *   - битое тело запроса — «край» (400), а не сбой (500).
 */

/* ─────────────────────────── вспомогательное ─────────────────────────── */

type FetchCall = { url: string; method: string; body: unknown }

const originalFetch = globalThis.fetch

/** Читает тело запроса до конца (тело — Node Readable). */
const readAll = async (body: unknown): Promise<string> => {
  if (!body) return ''
  const chunks: Buffer[] = []
  for await (const chunk of body as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const jsonResponse = (payload: unknown) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })

/* ───────────────────── 1. повтор с телом-файлом ───────────────────── */

describe('uploadLocalFileToYandex — повтор берёт свежее тело', () => {
  let dir: string
  let file: string
  let content: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gonba-409-'))
    content = 'X'.repeat(2048)
    file = path.join(dir, 'payload.bin')
    await fs.writeFile(file, content)

    // Модуль читает лимиты повторов при загрузке — задаём их ДО импорта.
    process.env.YANDEX_DISK_TOKEN = 'test-token'
    process.env.YANDEX_DISK_RETRIES = '1'
    process.env.YANDEX_DISK_BACKOFF_MS = '1'
    vi.resetModules()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.YANDEX_DISK_TOKEN
    delete process.env.YANDEX_DISK_RETRIES
    delete process.env.YANDEX_DISK_BACKOFF_MS
  })

  it('после обрыва сети повтор уходит с ПОЛНЫМ телом, а не с прочитанным', async () => {
    const calls: FetchCall[] = []
    const bodies: string[] = []

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body })

      if (url.includes('/resources/upload')) {
        return jsonResponse({ href: 'https://upload.test/put' })
      }
      if (url === 'https://upload.test/put') {
        bodies.push(await readAll(init?.body))
        if (bodies.length === 1) {
          // Сеть отвалилась после того, как тело ушло серверу.
          throw new TypeError('fetch failed')
        }
        return new Response('ok', { status: 200 })
      }
      // Создание папок (`ensureYandexPath`) — успех.
      return jsonResponse({})
    }) as typeof fetch

    const { uploadLocalFileToYandex } = await import('@/server/integrations/yandex-disk')

    await expect(uploadLocalFileToYandex(file, '/media/payload.bin')).resolves.toBe(true)

    const puts = calls.filter((c) => c.url === 'https://upload.test/put')
    expect(puts).toHaveLength(2)
    // Главное: вторая попытка — это НОВЫЙ поток с полным содержимым.
    expect(puts[1].body).not.toBe(puts[0].body)
    expect(bodies[0]).toBe(content)
    expect(bodies[1]).toBe(content)
  })

  it('поток неудачной попытки закрывается (файловый дескриптор не висит)', async () => {
    const streams: Array<{ destroyed?: boolean }> = []

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/resources/upload')) {
        return jsonResponse({ href: 'https://upload.test/put' })
      }
      if (url === 'https://upload.test/put') {
        const body = init?.body as { destroyed?: boolean } | undefined
        if (body) streams.push(body)
        // Обрыв ДО чтения тела — самый частый случай «тело осталось непрочитанным».
        throw new TypeError('fetch failed')
      }
      return jsonResponse({})
    }) as typeof fetch

    const { uploadLocalFileToYandex } = await import('@/server/integrations/yandex-disk')

    await expect(uploadLocalFileToYandex(file, '/media/payload.bin')).rejects.toThrow(
      'Yandex Disk upload: request failed',
    )

    expect(streams.length).toBeGreaterThan(0)
    expect(streams.every((s) => s.destroyed === true)).toBe(true)
  })

  it('ошибка в логе — настоящая причина, а не «disturbed body»', async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      if (url.includes('/resources/upload')) {
        return jsonResponse({ href: 'https://upload.test/put' })
      }
      if (url === 'https://upload.test/put') {
        throw new TypeError('fetch failed')
      }
      return jsonResponse({})
    }) as typeof fetch

    const { uploadLocalFileToYandex } = await import('@/server/integrations/yandex-disk')

    // Причина обязана быть В СООБЩЕНИИ ошибки: её кладёт в лог и в `yandexError`
    // вызывающий (`collections/Media.ts` пишет `error.message`), а не `body`.
    await expect(uploadLocalFileToYandex(file, '/media/payload.bin')).rejects.toThrow(/fetch failed/)
    await expect(uploadLocalFileToYandex(file, '/media/payload.bin')).rejects.not.toThrow(
      /disturbed or locked/,
    )
  })
})

/* ─────────────── 2. нормализация пути: одна реализация ─────────────── */

/**
 * Заголовки общего клиента: токен Я.Диска на месте, заголовки вызывающего не
 * теряются, а чужой Authorization подменяется токеном.
 *
 * Ловушка, которую это закрывает: разброс объекта `{...init.headers}` у
 * экземпляра `Headers` молча даёт пустой результат — заголовки вызывающего
 * исчезают, и ошибка видна только как «Диск не отвечает».
 */
describe('yandexFetch — заголовки', () => {
  let seen: Headers | null = null

  beforeEach(async () => {
    process.env.YANDEX_DISK_TOKEN = 'test-token'
    seen = null
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seen = new Headers(init?.headers)
      return new Response('ok', { status: 200 })
    }) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.YANDEX_DISK_TOKEN
  })

  it('токен подставляется, заголовок вызывающего сохраняется', async () => {
    const { yandexFetch } = await import('@/server/integrations/yandex-disk')
    await yandexFetch('https://cloud-api.yandex.net/v1/disk/resources', {
      headers: { Accept: 'application/json' },
    }, 'test')

    expect(seen?.get('authorization')).toBe('OAuth test-token')
    expect(seen?.get('accept')).toBe('application/json')
  })

  it('экземпляр Headers вызывающего не теряется (а не молча пустеет)', async () => {
    const { yandexFetch } = await import('@/server/integrations/yandex-disk')
    await yandexFetch(
      'https://cloud-api.yandex.net/v1/disk/resources',
      { headers: new Headers({ 'X-Test': 'kept' }) },
      'test',
    )

    expect(seen?.get('x-test')).toBe('kept')
    expect(seen?.get('authorization')).toBe('OAuth test-token')
  })

  it('свой Authorization вызывающего не проходит — токен важнее', async () => {
    const { yandexFetch } = await import('@/server/integrations/yandex-disk')
    await yandexFetch(
      'https://cloud-api.yandex.net/v1/disk/resources',
      { headers: { Authorization: 'Bearer foreign-token' } },
      'test',
    )

    expect(seen?.get('authorization')).toBe('OAuth test-token')
  })

  it('без токена — прежний текст ошибки', async () => {
    delete process.env.YANDEX_DISK_TOKEN
    const { yandexFetch } = await import('@/server/integrations/yandex-disk')

    await expect(
      yandexFetch('https://cloud-api.yandex.net/v1/disk/resources', {}, 'test'),
    ).rejects.toThrow('YANDEX_DISK_TOKEN is not configured')
  })
})
/**
 * Прежние копии `normalizeApiPath` — эталон поведения. Собраны из шести файлов
 * (два написаны «в столбик», четыре — в одну строку), но по сути это две
 * реализации: «списочная» и «короткая».
 */
const legacyListActions = (value: string) => {
  let targetPath = value.trim()
  if (
    targetPath.startsWith('/disk:') ||
    targetPath.startsWith('/app:') ||
    targetPath.startsWith('/urn:')
  ) {
    targetPath = targetPath.slice(1)
  }
  if (targetPath.startsWith('disk:')) {
    return targetPath.replace(/^disk:/, '')
  }
  if (targetPath.startsWith('app:')) {
    return targetPath.replace(/^app:/, '')
  }
  return targetPath
}

const legacyShort = (value: string) => {
  let path = value.trim()
  if (path.startsWith('/disk:') || path.startsWith('/app:') || path.startsWith('/urn:')) {
    path = path.slice(1)
  }
  if (path.startsWith('disk:')) {
    return path.replace(/^disk:/, '')
  }
  if (path.startsWith('app:')) {
    return path.replace(/^app:/, '')
  }
  return path
}

const LEGACY_CASES = [
  '/media/file.jpg',
  'media/file.jpg',
  '/disk:/media/file.jpg',
  'disk:/media/file.jpg',
  '/app:/media/file.jpg',
  'app:/media/file.jpg',
  '/urn:disk:/media/file.jpg',
  'urn:disk:/media/file.jpg',
  '  /media/file.jpg  ',
  '',
  '/',
  '/public-galleries/project/photo.jpg',
]

describe('normalizeApiPath — одна реализация на проект', () => {
  it('совпадает с обеими прежними копиями на всём наборе входов', async () => {
    const { normalizeApiPath } = await import('@/server/integrations/yandex-disk')
    for (const input of LEGACY_CASES) {
      expect(normalizeApiPath(input), `вход: ${JSON.stringify(input)}`).toBe(legacyListActions(input))
      expect(normalizeApiPath(input), `вход: ${JSON.stringify(input)}`).toBe(legacyShort(input))
    }
  })

  it('не-строка даёт пустой путь, а не исключение', async () => {
    const { normalizeApiPath } = await import('@/server/integrations/yandex-disk')
    expect(normalizeApiPath(123 as unknown as string)).toBe('')
    expect(normalizeApiPath(undefined as unknown as string)).toBe('')
    expect(normalizeApiPath(null as unknown as string)).toBe('')
  })
})

/* ────────────────── 3. битое тело — край (400), не сбой ────────────────── */

vi.mock('@/server/auth/requireAdmin', () => ({
  requireAdmin: async () => ({ authorized: true, status: 200, message: '' }),
}))

// `list-actions.ts` тянет `@payload-config` — для проверки разбора тела он не
// нужен, а конфиг Payload грузится тяжело. Заглушка убирает эту стоимость.
vi.mock('@payload-config', () => ({ default: {} }))

describe('маршруты Яндекс.Диска — битое тело даёт 400, а не 500', () => {
  beforeEach(() => {
    process.env.YANDEX_DISK_TOKEN = 'test-token'
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.YANDEX_DISK_TOKEN
  })

  const brokenJsonRequest = () =>
    new Request('https://gonba.test/api/yadisk/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"path": "/media", ',
    })

  it('handleYadiskUploadPost: оборванное тело → 400', async () => {
    const { handleYadiskUploadPost } = await import('@/server/endpoints/yadisk/upload')
    const res = await handleYadiskUploadPost(brokenJsonRequest())
    expect(res.status).toBe(400)
  })

  it('handleYadiskPost: оборванное тело → 400', async () => {
    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    const res = await handleYadiskPost(brokenJsonRequest())
    expect(res.status).toBe(400)
  })

  it('корректное тело по-прежнему обрабатывается (поведение не изменилось)', async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      if (url.includes('/resources/upload')) {
        return jsonResponse({ href: 'https://upload.test/put' })
      }
      return jsonResponse({})
    }) as typeof fetch

    const { handleYadiskUploadPost } = await import('@/server/endpoints/yadisk/upload')
    const res = await handleYadiskUploadPost(
      new Request('https://gonba.test/api/yadisk/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '/media', filename: 'photo.jpg' }),
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data?: { href?: string } }
    expect(body.data?.href).toBe('https://upload.test/put')
  })

  it('не-строковый путь не превращается в «[object Object]» на Диске', async () => {
    const requested: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      requested.push(String(input))
      return jsonResponse({})
    }) as typeof fetch

    const { handleYadiskPost } = await import('@/server/endpoints/yadisk/list-actions')
    const res = await handleYadiskPost(
      new Request('https://gonba.test/api/yadisk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create-folder', path: { junk: true }, name: 'ok' }),
      }),
    )

    // Раньше `String(body.path)` давало «[object Object]», и такая папка
    // создавалась на Я.Диске по-настоящему. Теперь путь не-строки = «пути нет»
    // (для create-folder это корень), и мусорного имени на Диске не возникает.
    expect(requested.join(' ')).not.toContain('[object Object]')
    expect(res.status).toBe(200)
    expect(decodeURIComponent(requested.join(' '))).toContain('/ok')
  })
})
