import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #1246 — «безопасное обслуживание». Клиент Яндекс.Диска:
 * повтор не оставляет ответы незакрытыми, отказ несёт причину, а «токен Диска
 * не задан» распознаёт сам клиент.
 *
 * **Класс дефекта — «ресурс не освобождён» и «правило живёт в копиях».**
 *
 * 1. **Тело выбрасываемого ответа не освобождалось.** Ответ с повторяемым
 *    статусом (408/429/500/502/503/504) выбрасывался, не будучи прочитанным.
 *    В Node `fetch` (undici) непрочитанное тело **держит сокет занятым** — то
 *    есть каждый повтор оставлял после себя одно занятое соединение с Диском.
 *    Чем больше повторов, тем больше занятых сокетов; когда пул исчерпан,
 *    следующие запросы к Диску встают в очередь и висят. Отказ Диска — ровно
 *    та ситуация, в которой клиент повторяет, то есть хуже всего подводил
 *    сам клиент.
 *
 * 2. **Фабрика тела стояла вне `try/catch`.** Её сбой (нет файла, нет прав на
 *    чтение) уходил наружу сырым `ENOENT: no such file or directory` — без
 *    слова «upload» и без указания, что именно сломалось. Сетевой сбой при
 *    этом давал форму «<операция>: request failed — <причина>», то есть две
 *    разные формы одного и того же отказа.
 *
 * 3. **«Токен Диска не задан» распознавался по тексту ошибки.** Ошибку рождал
 *    клиент, а узнавал её маршрут — по копии предиката в своём файле. Связка
 *    «клиент бросил ↔ маршрут узнал» держалась на совпадении строк, объявленных
 *    в двух файлах: правка текста в клиенте молча ломала распознавание, и
 *    админский маршрут вместо тихого отката на список медиа отдавал 500.
 *
 * **Приёмка — красный на откаченном фиксе:** откат каждой правки краснит
 * свой тест (тело ответа — на отменённом потоке, фабрика тела — на форме
 * отказа, предикат — на гарте «объявлено ровно в одном файле»).
 */

/* ─────────────────────────── вспомогательное ─────────────────────────── */

const originalFetch = globalThis.fetch

/**
 * Ответ с **незакрытым** телом-потоком: `cancel()` источника — признак того,
 * что тело освободили. Поток намеренно не закрывается: у закрытого потока
 * отмена не доходит до источника, и признак не сработал бы.
 */
const makeCancellableResponse = (status: number) => {
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('payload'))
    },
    cancel() {
      cancelled = true
    },
  })
  const response = new Response(stream, { status })
  return { response, wasCancelled: () => cancelled }
}

/** Ответ с закрытым телом — его можно прочитать (`res.text()`). */
const makeReadableResponse = (status: number, body: string) => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body))
      controller.close()
    },
  })
  return new Response(stream, { status })
}

const SRC = join(__dirname, '..', '..', 'src')

const walk = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...walk(full))
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full)
  }
  return found
}

/**
 * Убирает комментарии, чтобы гвард смотрел на **код**, а не на текст.
 *
 * Без этого гарт ловил бы сам себя: в докстрингах объясняется, какие правила
 * были до правки, — и это выглядело бы как нарушение. Комментарий — не
 * правило; правило — то, что исполняется.
 */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

const read = (file: string) => readFileSync(file, 'utf8')

const relative = (file: string) => relativePath(SRC, file).split(/[\\/]/).join('/')

/* ─────────────── 1. тело выбрасываемого ответа освобождается ─────────────── */

describe('#1246 — повтор освобождает тело ответа, а не оставляет сокет занятым', () => {
  beforeEach(async () => {
    process.env.YANDEX_DISK_TOKEN = 'test-token'
    // Модуль читает лимиты повторов при загрузке — задаём их ДО импорта.
    process.env.YANDEX_DISK_RETRIES = '2'
    process.env.YANDEX_DISK_BACKOFF_MS = '1'
    vi.resetModules()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.YANDEX_DISK_TOKEN
    delete process.env.YANDEX_DISK_RETRIES
    delete process.env.YANDEX_DISK_BACKOFF_MS
  })

  it('ответы неудачных попыток тело отпускают — сокет не остаётся занятым', async () => {
    const attempts: Array<{ response: Response; wasCancelled: () => boolean }> = []
    let call = 0

    globalThis.fetch = (async () => {
      call += 1
      const made = makeCancellableResponse(call < 3 ? 503 : 200)
      attempts.push(made)
      return made.response
    }) as typeof fetch

    const { yandexFetch } = await import('@/server/integrations/yandex-disk')
    const res = await yandexFetch('https://cloud-api.yandex.net/v1/disk/resources', {}, 'test')

    expect(res.status).toBe(200)
    expect(call).toBe(3)

    // Первая и вторая попытки — повторяемый статус: их ответы выброшены, и
    // **тело каждого обязано быть освобождено**.
    expect(attempts[0].wasCancelled()).toBe(true)
    expect(attempts[1].wasCancelled()).toBe(true)
    expect(attempts[0].response.bodyUsed).toBe(true)
    expect(attempts[1].response.bodyUsed).toBe(true)
  })

  it('ответ успешной попытки остаётся целым — клиент его не вычитывает', async () => {
    const made = makeReadableResponse(200, 'ok')
    globalThis.fetch = (async () => made) as typeof fetch

    const { yandexFetch } = await import('@/server/integrations/yandex-disk')
    const res = await yandexFetch('https://cloud-api.yandex.net/v1/disk/resources', {}, 'test')

    expect(await res.text()).toBe('ok')
    expect(made.bodyUsed).toBe(true)
  })

  it('ответ БЕЗ повтора остаётся целым — поведение прежнее', async () => {
    const made = makeReadableResponse(404, 'нет документа')
    globalThis.fetch = (async () => made) as typeof fetch

    const { yandexFetch } = await import('@/server/integrations/yandex-disk')
    const res = await yandexFetch('https://cloud-api.yandex.net/v1/disk/resources', {}, 'test')

    expect(res.status).toBe(404)
    expect(await res.text()).toBe('нет документа')
  })

  it('счёт попыток прежний — столько же запросов, сколько и раньше', async () => {
    const fetchSpy = vi.fn(async () => new Response('busy', { status: 503 }))
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const { yandexFetch } = await import('@/server/integrations/yandex-disk')
    const res = await yandexFetch('https://cloud-api.yandex.net/v1/disk/resources', {}, 'test')

    // YANDEX_DISK_RETRIES=2 → 3 попытки (как и до правки).
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(res.status).toBe(503)
  })
})

/* ─────────────── 2. сбой фабрики тела несёт причину ─────────────── */

describe('#1246 — отказ клиента несёт причину, а какой операции', () => {
  beforeEach(async () => {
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

  it('сбой фабрики тела даёт отказ клиента с названием операции и причиной', async () => {
    const fetchSpy = vi.fn(async () => new Response('never', { status: 200 }))
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const { yandexFetch, YandexDiskError } = await import('@/server/integrations/yandex-disk')

    const failure = await yandexFetch(
      'https://upload.test/put',
      {},
      'Yandex Disk upload',
      () => {
        throw new Error('ENOENT: no such file or directory')
      },
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(YandexDiskError)
    expect((failure as Error).message).toBe(
      'Yandex Disk upload: request failed — ENOENT: no such file or directory',
    )
    // Запрос не уходил: тело не собралось — нечего и отправлять.
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('сетевой сбой сохраняет прежнюю форму отказа', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch

    const { yandexFetch, YandexDiskError } = await import('@/server/integrations/yandex-disk')

    const failure = await yandexFetch(
      'https://cloud-api.yandex.net/v1/disk/resources',
      {},
      'Yandex Disk list',
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(YandexDiskError)
    expect((failure as Error).message).toBe('Yandex Disk list: request failed — fetch failed')
  })
})

/* ─────────────── 3. «токен не задан» распознаёт клиент ─────────────── */

describe('#1246 — отказ «токен Диска не задан» распознаёт сам клиент', () => {
  beforeEach(async () => {
    process.env.YANDEX_DISK_TOKEN = 'test-token'
    vi.resetModules()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.YANDEX_DISK_TOKEN
  })

  it('ошибка клиента без токена узнаётся предикатом клиента', async () => {
    delete process.env.YANDEX_DISK_TOKEN
    const { yandexFetch, isYandexDiskTokenMissing } = await import(
      '@/server/integrations/yandex-disk'
    )

    const failure = await yandexFetch(
      'https://cloud-api.yandex.net/v1/disk/resources',
      {},
      'Yandex Disk list',
    ).catch((error: unknown) => error)

    expect(isYandexDiskTokenMissing(failure)).toBe(true)
  })

  it('текст отказа прежний — оператор видит то же сообщение', async () => {
    delete process.env.YANDEX_DISK_TOKEN
    const { yandexFetch } = await import('@/server/integrations/yandex-disk')

    await expect(
      yandexFetch('https://cloud-api.yandex.net/v1/disk/resources', {}, 'Yandex Disk list'),
    ).rejects.toThrow('YANDEX_DISK_TOKEN is not configured')
  })

  it('прочий отказ предикатом не опознаётся', async () => {
    const { isYandexDiskTokenMissing } = await import('@/server/integrations/yandex-disk')

    expect(isYandexDiskTokenMissing(new Error('Диск недоступен'))).toBe(false)
    expect(isYandexDiskTokenMissing(undefined)).toBe(false)
    expect(isYandexDiskTokenMissing({ message: 'YANDEX_DISK_TOKEN is not configured' })).toBe(
      false,
    )
  })
})

/* ─────────────── 4. правило объявлено ровно в одном месте ─────────────── */

describe('#1246 — правило «токен не задан» и клиент Диска — по одному месту', () => {
  const files = walk(SRC)

  it('обход исходников что-то нашёл — иначе проверки ниже декоративны', () => {
    expect(files.length).toBeGreaterThan(50)
  })

  it('текст отказа «токен не задан» объявлен ровно в одном файле', () => {
    const offenders = files
      .filter((file) => stripComments(read(file)).includes("'YANDEX_DISK_TOKEN is not configured'"))
      .map(relative)
      .filter((file) => file !== 'server/integrations/yandex-disk.ts')

    expect(offenders).toEqual([])
  })

  it('предикат «токен не задан» живёт в клиенте, а не в маршруте', () => {
    const offenders = files
      .filter((file) => /isTokenMissingError\s*=/.test(stripComments(read(file))))
      .map(relative)

    expect(offenders).toEqual([])
  })

  it('заголовки Диска не собираются вручную — клиент один', () => {
    const offenders = files
      .filter((file) => stripComments(read(file)).includes('headers: getHeaders()'))
      .map(relative)

    expect(offenders).toEqual([])
  })

  it('нижний уровень повтора зовётся только из клиента и из presigned-загрузки', () => {
    const client = stripComments(read(join(SRC, 'server', 'integrations', 'yandex-disk.ts')))
    // Ровно два вызова: из `yandexFetch` (клиент API Диска) и из presigned-загрузки
    // (туда OAuth-заголовок не идёт — ссылка уже подписана).
    const calls = client.match(/withRetry\(/g) ?? []
    expect(calls.length).toBe(2)
    expect(client).toContain('Yandex Disk upload')
    // Ни один вызов API Диска не собирает заголовки вручную.
    expect(client).not.toContain('headers: getHeaders()')
  })
})
