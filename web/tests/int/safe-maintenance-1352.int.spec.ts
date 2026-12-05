import { join } from 'node:path'

import type { Payload } from 'payload'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  files,
  read,
  relative,
  serverFiles,
  stripComments,
} from './helpers/serverScope'

/**
 * Промт КАРМАНА #1352 — «безопасное обслуживание». Слой внешних ответов:
 * **предел ожидания ответа — одно правило на весь проект**, а ответ, который мы
 * выбрасываем, **освобождает соединение**.
 *
 * **Класс дефекта — «правило живёт в копиях» + «область гарта ≠ область дефекта».**
 *
 * 1. **Предел ожидания ответа не везде.** Правило «обращение к внешнему сервису
 *    без предела ожидания — это не «медленно», а «висит»» было применено к
 *    клиенту Диска (`fetchYandexFile`) — и **только к нему**: правило жило
 *    приватной функцией одного клиента, поэтому до **скачивания фото VK-поста**
 *    (`server/integrations/vk-auto-sync.ts`) и до **самозапроса
 *    `/api/users/me`** (`utilities/getMeUser.ts`) оно не дошло. Зависшее
 *    соединение держало HTTP-запрос открытым до системных дефолтов Node
 *    (≈5 минут), а фото одного поста скачиваются **последовательно** — то есть
 *    одна серия зависаний съедала воркер Next на минуты.
 *
 * 2. **Тело выбрасываемого ответа не освобождалось.** Правило «ответ, который
 *    мы выбрасываем, надо освободить — иначе он занимает сокет» живёт в
 *    `server/http/releaseResponseBody.ts` и применялось в девяти местах. Десятое
 *    место — `utilities/getMeUser.ts` — оказалось **вне области обхода гарта**:
 *    гарт смотрел только `server/`, `app/api/`, `app/yadisk-api/` и
 *    `endpoints/`, а дефект лежал в папке `utilities/`. То есть **область
 *    проверки не совпадала с областью дефекта** — и гарт честно зелёный.
 *
 * **Приёмка — красный на откаченном фиксе:** откат каждой правки краснит свой
 * тест (предел ожидания — на висящем `fetch`; освобождение тела — на отменённом
 * потоке ответа; область гарта — на гарте «область включает `utilities/`»).
 */

/* ─────────────────────────── моки ─────────────────────────── */

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
}))

vi.mock('next/navigation', () => ({
  redirect: () => {
    throw new Error('redirect')
  },
}))

/* ─────────────────────────── вспомогательное ─────────────────────────── */

const originalFetch = globalThis.fetch

/**
 * Ответ с **незакрытым** телом-потоком: `cancel()` источника — признак того,
 * что тело освободили. Поток намеренно не закрывается: у закрытого потока
 * отмена не доходит до источника, и признак не сработал бы.
 */
const makeCancellableResponse = (status: number, headers?: Record<string, string>) => {
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('payload'))
    },
    cancel() {
      cancelled = true
    },
  })
  const response = new Response(stream, { status, headers })
  return { response, wasCancelled: () => cancelled }
}

/** Ответ с закрытым телом — его можно прочитать (`res.text()`). */
const makeReadableResponse = (status: number, body: string, headers?: Record<string, string>) => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body))
      controller.close()
    },
  })
  const response = new Response(stream, { status, headers })
  return { response, wasCancelled: () => false }
}

/**
 * Сервер, который **не отвечает никогда**, но честно уважает отмену.
 *
 * Именно так ведёт себя undici: соединение висит, пока клиент не прервал его
 * сигналом. Если подставленная заглушка игнорирует сигнал, то предел ожидания
 * не сможет сработать **никогда** — и гарт окажется декоративным.
 */
const makeHangingFetch = () => {
  const calls: string[] = []
  const impl = (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(url)
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(init.signal?.reason ?? new Error('aborted'))
      })
    })
  }
  return { impl: impl as unknown as typeof fetch, calls }
}

const SRC = join(__dirname, '..', '..', 'src')

/** Модуль, в котором живёт сам примитив — он и есть единственное исключение. */
const PRIMITIVE_FILE = 'server/http/fetchWithResponseTimeout.ts'

/**
 * Текст аргументов вызова: от открывающей скобки до парной закрывающей.
 *
 * Строки пропускаются целиком — иначе скобка внутри строки (`'a)b'`) сбила бы
 * счётчик и гарт смотрел бы не туда.
 */
const callArguments = (code: string, openParen: number): string => {
  let depth = 0
  let quote: string | null = null
  for (let i = openParen; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      if (depth === 0) return code.slice(openParen + 1, i)
    }
  }
  return code.slice(openParen + 1)
}

/**
 * Вызовы `fetch` — но **не** `fetchWithResponseTimeout` и не `fetchYandexFile`.
 *
 * Имена с префиксом отсекаются требованием открывающей скобки сразу после
 * имени: в `fetchWithResponseTimeout(` после `fetch` идёт `W`, а не `(`.
 */
const FETCH_CALL = /(?<![\w$])(fetch|fetchImpl)\s*\(/g

/* ─────────────── 1. общий примитив предела ожидания ответа ─────────────── */

describe('#1352 — общий примитив предела ожидания ответа', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.useRealTimers()
  })

  it('висящий ответ не вешает вызов — срабатывает предел ожидания', async () => {
    vi.useFakeTimers()
    const hanging = makeHangingFetch()
    globalThis.fetch = hanging.impl

    const { fetchWithResponseTimeout } = await import('@/server/http/fetchWithResponseTimeout')

    // Обработчик отказа присоединяем **до** прокрутки часов: иначе отказ
    // повиснет «необработанным» (vitest считает это ошибкой прогона).
    const settled = fetchWithResponseTimeout(
      'https://cdn.test/photo.jpg',
      {},
      15_000,
      new Error('Не дождались ответа'),
    ).then(
      () => null,
      (reason: unknown) => reason,
    )
    await vi.advanceTimersByTimeAsync(20_000)

    const error = await settled
    expect((error as Error | null)?.message).toContain('Не дождались ответа')
  })

  it('тело после ответа не обрывается по таймауту', async () => {
    vi.useFakeTimers()
    // Ответ приходит сразу, а тело отдаётся **позже** предела ожидания:
    // обрыв тела по таймауту означал бы «тихо отдал битый файл».
    globalThis.fetch = (async () => {
      const stream = new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          controller.enqueue(new TextEncoder().encode('payload'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    }) as unknown as typeof fetch

    const { fetchWithResponseTimeout } = await import('@/server/http/fetchWithResponseTimeout')

    const res = await fetchWithResponseTimeout('https://cdn.test/photo.jpg', {}, 15_000)
    await vi.advanceTimersByTimeAsync(30_000)

    await expect(res.text()).resolves.toBe('payload')
  })

  it('успешный ответ доходит целым', async () => {
    const made = makeReadableResponse(200, 'ok')
    globalThis.fetch = (async () => made.response) as typeof fetch

    const { fetchWithResponseTimeout } = await import('@/server/http/fetchWithResponseTimeout')

    const res = await fetchWithResponseTimeout('https://cdn.test/photo.jpg', {}, 15_000)

    await expect(res.text()).resolves.toBe('ok')
  })

  it('без заданной причины отказ по таймауту — стандартный AbortError Node', async () => {
    vi.useFakeTimers()
    const hanging = makeHangingFetch()
    globalThis.fetch = hanging.impl

    const { fetchWithResponseTimeout } = await import('@/server/http/fetchWithResponseTimeout')

    const settled = fetchWithResponseTimeout('https://cdn.test/photo.jpg', {}, 15_000).then(
      () => null,
      (reason: unknown) => reason,
    )
    await vi.advanceTimersByTimeAsync(20_000)

    // Клиент Диска отдаёт этот отказ в ответе маршрута как есть — поэтому
    // причина отказа по умолчанию должна остаться прежней.
    const error = await settled
    expect((error as { name?: string } | null)?.name).toBe('AbortError')
  })
})

/* ─────────────── 2. скачивание фото VK-поста упирается в предел ─────────────── */

describe('#1352 — скачивание фото VK-поста не вешает автосинк', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.useRealTimers()
  })

  it('висящий ответ не вешает вызов — фото пропущено, причина в логе', async () => {
    vi.useFakeTimers()
    const hanging = makeHangingFetch()
    globalThis.fetch = hanging.impl
    const { downloadDedupMedia } = await import('@/server/integrations/vk-auto-sync')
    const payload = { logger: { warn: vi.fn() } } as unknown as Payload

    const promise = downloadDedupMedia(
      payload,
      'https://cdn.test/photo.jpg',
      'photo.jpg',
      new Map<string, number>(),
    )
    await vi.advanceTimersByTimeAsync(30_000)

    await expect(promise).resolves.toBeNull()
    const warn = payload.logger.warn as unknown as ReturnType<typeof vi.fn>
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]?.[0])).toContain('Не дождались ответа')
  })

  it('успешное фото скачивается — результат прежний', async () => {
    const made = makeReadableResponse(200, 'photo-bytes')
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { downloadDedupMedia } = await import('@/server/integrations/vk-auto-sync')
    const created: Array<Record<string, unknown>> = []
    const payload = {
      logger: { warn: vi.fn() },
      find: async () => ({ docs: [] }),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data)
        return { id: 42 }
      },
    } as unknown as Payload

    const id = await downloadDedupMedia(
      payload,
      'https://cdn.test/photo.jpg',
      'photo.jpg',
      new Map<string, number>(),
    )

    // Причина сбоя — в лог самого модуля; показываем её в сообщении теста,
    // иначе отказ выглядел бы как «просто null».
    const warn = payload.logger.warn as unknown as ReturnType<typeof vi.fn>
    expect(id, JSON.stringify(warn.mock.calls)).toBe(42)
    expect(created).toHaveLength(1)
  })
})

/* ─────────────── 3. самозапрос /api/users/me ─────────────── */

describe('#1352 — самозапрос /api/users/me: предел ожидания и освобождение тела', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.useRealTimers()
  })

  it('не-JSON ответ освобождает тело — сокет не остаётся занятым', async () => {
    const made = makeCancellableResponse(200, { 'content-type': 'text/html' })
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { getMeUser } = await import('@/utilities/getMeUser')

    // Ни один кандидат не ответил JSON — значит, ответа нет.
    await expect(getMeUser()).rejects.toThrow()

    expect(made.wasCancelled()).toBe(true)
    expect(made.response.bodyUsed).toBe(true)
  })

  it('висящий ответ уходит следующему кандидату — страница не висит', async () => {
    vi.useFakeTimers()
    let call = 0
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      call += 1
      if (call === 1) {
        // Первый кандидат (публичный адрес) не отвечает — но уважает отмену,
        // как undici: иначе предел ожидания не сможет сработать никогда.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'))
          })
        })
      }
      const made = makeReadableResponse(200, JSON.stringify({ user: { id: 7 } }), {
        'content-type': 'application/json',
      })
      return Promise.resolve(made.response)
    }) as unknown as typeof fetch

    const { getMeUser } = await import('@/utilities/getMeUser')
    const promise = getMeUser()
    await vi.advanceTimersByTimeAsync(30_000)

    const result = await promise
    expect(result.user.id).toBe(7)
  })
})

/* ─────────────── 4. правило в одном месте, область гарта = область дефекта ─────────────── */

describe('#1352 — правило «предел ожидания ответа» живёт в одном файле', () => {
  it('обход что-то нашёл — иначе проверки ниже декоративны', () => {
    expect(files.length).toBeGreaterThan(50)
    expect(serverFiles.length).toBeGreaterThan(20)
  })

  it('область обхода включает серверный код ВНЕ server/ и app/api/', () => {
    // Именно этот файл прятал дефект: он серверный (тянет `next/headers`), но
    // лежит в `utilities/`, а прежняя область гарта смотрела только на
    // `server/`, `app/api/`, `app/yadisk-api/` и `endpoints/`.
    expect(serverFiles.map(relative)).toContain('utilities/getMeUser.ts')
  })

  it('примитив объявлен ровно в одном файле проекта', () => {
    const offenders = files
      .filter((file) =>
        /(?:export\s+)?(?:const|async function)\s+fetchWithResponseTimeout\b/.test(
          stripComments(read(file)),
        ),
      )
      .map(relative)

    expect(offenders).toEqual([PRIMITIVE_FILE])
  })

  it('общий модуль правила не помечен `server-only` — его тянет payload.config', () => {
    const code = read(join(SRC, 'server', 'http', 'fetchWithResponseTimeout.ts'))

    expect(code).not.toMatch(/^\s*import\s+'server-only'/m)
  })

  it('общий примитив берут все места, которым предел нужен', () => {
    const users = [
      'server/integrations/yandex-disk.ts',
      'server/integrations/vk-auto-sync.ts',
      'utilities/getMeUser.ts',
      'endpoints/seed/index.ts',
    ]
    const missing = users.filter((rel) => !read(join(SRC, ...rel.split('/'))).includes('fetchWithResponseTimeout('))

    expect(missing).toEqual([])
  })

  it('в серверном коде нет обращения к внешнему сервису без предела ожидания', () => {
    const offenders: string[] = []

    for (const file of serverFiles) {
      const rel = relative(file)
      if (rel === PRIMITIVE_FILE) continue
      const code = stripComments(read(file))

      for (const match of code.matchAll(FETCH_CALL)) {
        const openParen = (match.index ?? 0) + match[0].length - 1
        const args = callArguments(code, openParen)

        const hasSignal = /\bsignal\s*:/.test(args)
        if (!hasSignal) {
          offenders.push(`${rel} → ${match[1]}(...)`)
          continue
        }
        // `signal: controller.signal` — предел есть только если контроллер
        // действительно обрывается по таймеру.
        if (/controller\.signal/.test(args) && !/controller\.abort\(/.test(code)) {
          offenders.push(`${rel} → ${match[1]}(...) без controller.abort()`)
        }
      }
    }

    expect(offenders).toEqual([])
  })
})
