import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

import type { Payload } from 'payload'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Область обхода — **общая** с гартом #1352 (`helpers/serverScope.ts`).
 *
 * Область расширена 05.12 (промт КАРМАНА #1352): прежде она была только
 * каталогами (`server`, `app/api`, `app/yadisk-api`, `endpoints`), и дефект в
 * `utilities/getMeUser.ts` — выброшенное тело ответа **плюс** отсутствие
 * предела ожидания — остался **невидимым**: гарт был честно зелёный, потому
 * что смотрел не туда. `src/app/(frontend)` и `src/components` в область **не
 * входят** — там выбрасываемое тело закрывает сам браузер.
 */
import { serverFiles } from './helpers/serverScope'

/**
 * Промт КАРМАНА #1265 — «безопасное обслуживание». Слой внешних клиентов:
 * ответ, который мы выбрасываем, освобождает соединение; секрет клиента
 * читается по требованию.
 *
 * **Класс дефекта — «ресурс не освобождён» и «правило живёт в копиях».**
 *
 * 1. **Тело выбрасываемого ответа не освобождалось.** Тело `Response`, которое не
 *    прочитано, **держит сокет занятым** (в Node `fetch` — undici). Правило
 *    проекта («Ответ, который выбрасывают, надо освободить — иначе он занимает
 *    сокет») было записано и **применено ровно в одном клиенте** — Яндекс.Диске
 *    (промт #1246), где оно жило **приватной функцией**. Остальные клиенты и
 *    маршруты его молча не знали: клиент VK-шлюза, автосинк ВК, классификатор,
 *    публичная раздача медиа, предпросмотр, выбор картинки для карусели,
 *    информер Метрики и bootstrap секретов — восемь мест, где тело выбрасываемого
 *    ответа оставалось непрочитанным.
 *
 * 2. **Секрет клиента читался на импорте, а не по требованию.**
 *    `SARAFAN_GATEWAY_KEY` доставляет комната КАРМАНА, а vault-recovery наполняет
 *    `process.env` уже после того, как модули могли захватить значение в константу.
 *    Клиент держал константу, а три соседних места читали ту же переменную по
 *    требованию — одна переменная, два способа чтения, разошлись.
 *
 * **Приёмка — красный на откаченном фиксе:** откат каждой правки краснит свой
 * тест (освобождение тела — на отменённом потоке ответа; правило в одном файле —
 * на гарте «объявлено ровно в одном файле»; чтение ключа по требованию — на
 * гарте «ключ читается по требованию»).
 */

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
const makeReadableResponse = (status: number, body: string) => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body))
      controller.close()
    },
  })
  const response = new Response(stream, { status })
  return { response, wasCancelled: () => false }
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

const files = walk(SRC)

/**
 * Серверные файлы: корни, где код исполняется в Node, **плюс** модули вне
 * этих корней, которые тянут серверный рантайм Next (`next/headers`,
 * `next/server`, `next/cache`) — см. `helpers/serverScope.ts`.
 *
 * **Область расширена 05.12 (промт КАРМАНА #1352).** Прежде область была
 * только каталогами (`server`, `app/api`, `app/yadisk-api`, `endpoints`), и
 * дефект в `utilities/getMeUser.ts` (выброшенное тело ответа **плюс**
 * отсутствие предела ожидания) остался **невидимым**: гарт был честно зелёный,
 * потому что смотрел не туда. `src/app/(frontend)` и `src/components` в
 * область **не входят** — там выбрасываемое тело закрывает сам браузер.
 */

/**
 * Текст ветки, которая начинается с проверки `!x.ok`: до конца `if`-блока либо
 * до конца однострочного утверждения.
 *
 * Именно **ветка**, а не весь файл: иначе проверка «тело прочитано» satisfied-илась
 * бы чужим `res.json()` из соседней ветки — и откат правки в одной ветке остался
 * бы зелёным (замер 05.12: так и вышло в первой версии гарта).
 */
const branchAfter = (code: string, index: number): string => {
  let depth = 0
  let sawBlock = false
  for (let i = index; i < code.length && i < index + 600; i++) {
    const ch = code[i]
    if (ch === '{') {
      depth += 1
      sawBlock = true
      continue
    }
    if (ch === '}') {
      if (!sawBlock) return code.slice(index, i)
      depth -= 1
      if (depth === 0) return code.slice(index, i + 1)
      continue
    }
    if (ch === ';' && depth === 0) return code.slice(index, i + 1)
  }
  return code.slice(index, index + 600)
}

/* ─────────────── 1. помощник освобождает тело выбрасываемого ответа ─────────────── */

describe('#1265 — выбрасываемый ответ освобождает соединение', () => {
  it('помощник освобождает тело ответа — сокет не остаётся занятым', async () => {
    const made = makeCancellableResponse(503)
    const { releaseResponseBody } = await import('@/server/http/releaseResponseBody')

    await releaseResponseBody(made.response)

    expect(made.wasCancelled()).toBe(true)
    expect(made.response.bodyUsed).toBe(true)
  })

  it('тело, которое уже прочитано, не роняет помощника', async () => {
    const made = makeReadableResponse(200, 'ok')
    const { releaseResponseBody } = await import('@/server/http/releaseResponseBody')

    await expect(made.response.text()).resolves.toBe('ok')
    await expect(releaseResponseBody(made.response)).resolves.toBeUndefined()
  })

  it('ответ без тела (204) не роняет помощника', async () => {
    const { releaseResponseBody } = await import('@/server/http/releaseResponseBody')
    const empty = new Response(null, { status: 204 })

    await expect(releaseResponseBody(empty)).resolves.toBeUndefined()
  })
})

/* ─────────────── 2. клиент VK-шлюза освобождает выбрасываемый ответ ─────────────── */

describe('#1265 — клиент VK-шлюза освобождает выбрасываемый ответ', () => {
  beforeEach(() => {
    process.env.SARAFAN_GATEWAY_KEY = 'test-key'
    vi.resetModules()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.SARAFAN_GATEWAY_KEY
  })

  it('отказ 503 — тело освобождено, текст прежний', async () => {
    const made = makeCancellableResponse(503)
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { gatewayCall } = await import('@/server/integrations/vk-gateway')

    await expect(gatewayCall('wall.get', {})).rejects.toThrow(
      'VK Gateway: недоступен / нет живого токена (503)',
    )
    expect(made.wasCancelled()).toBe(true)
  })

  it('отказ 401 — тело освобождено, текст прежний', async () => {
    const made = makeCancellableResponse(401)
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { gatewayCall } = await import('@/server/integrations/vk-gateway')

    await expect(gatewayCall('wall.get', {})).rejects.toThrow('VK Gateway: неверный ключ (401)')
    expect(made.wasCancelled()).toBe(true)
  })

  it('отказ 429 — тело освобождено, Retry-After прежний', async () => {
    const made = makeCancellableResponse(429, { 'retry-after': '7' })
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { gatewayCall } = await import('@/server/integrations/vk-gateway')

    await expect(gatewayCall('wall.get', {})).rejects.toThrow(
      'VK Gateway: превышена квота (429), Retry-After=7s',
    )
    expect(made.wasCancelled()).toBe(true)
  })

  it('прочий не-OK — тело освобождено, текст прежний', async () => {
    const made = makeCancellableResponse(500)
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { gatewayCall } = await import('@/server/integrations/vk-gateway')

    await expect(gatewayCall('wall.get', {})).rejects.toThrow('VK Gateway HTTP 500 (wall.get)')
    expect(made.wasCancelled()).toBe(true)
  })

  it('успешный ответ остаётся целым — клиент его не вычитывает', async () => {
    const made = makeReadableResponse(200, JSON.stringify({ ok: true, response: { count: 0, items: [] } }))
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { gatewayCall } = await import('@/server/integrations/vk-gateway')

    const result = await gatewayCall<{ count: number; items: unknown[] }>('wall.get', {})

    expect(result).toEqual({ count: 0, items: [] })
  })
})

/* ─────────────── 3. автосинк и классификатор освобождают тело отказа ─────────────── */

describe('#1265 — автосинк и классификатор освобождают тело отказа', () => {
  beforeEach(() => {
    process.env.SARAFAN_GATEWAY_KEY = 'test-key'
    vi.resetModules()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    delete process.env.SARAFAN_GATEWAY_KEY
    delete process.env.DEEPSEEK_API_KEY
  })

  it('скачивание фото освобождает тело отказа — результат прежний', async () => {
    const made = makeCancellableResponse(404)
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { downloadDedupMedia } = await import('@/server/integrations/vk-auto-sync')
    const payload = { logger: { warn: vi.fn() } } as unknown as Payload

    const id = await downloadDedupMedia(payload, 'https://cdn.test/photo.jpg', 'photo.jpg', new Map())

    expect(id).toBeNull()
    expect(made.wasCancelled()).toBe(true)
  })

  it('классификатор освобождает тело ответа провайдера — отзыв прежний', async () => {
    process.env.DEEPSEEK_API_KEY = 'test-key'
    const made = makeCancellableResponse(500)
    globalThis.fetch = (async () => made.response) as typeof fetch
    const { classifyVkPost } = await import('@/server/integrations/vk-classifier')

    const result = await classifyVkPost({
      title: 'Заголовок',
      text: 'Текст поста',
      sourceProjectSlug: 'project-slug',
      projects: [],
      categories: [],
    })

    expect(result.usedFallback).toBe(true)
    expect(result.rationale).toContain('DeepSeek ответил HTTP 500')
    expect(made.wasCancelled()).toBe(true)
  })
})

/* ─────────────── 4. правило объявлено ровно в одном файле ─────────────── */

describe('#1265 — правило «ответ, который выбрасываем, освобождаем» — по одному месту', () => {
  it('обход исходников что-то нашёл — иначе проверки ниже декоративны', () => {
    expect(files.length).toBeGreaterThan(50)
    expect(serverFiles.length).toBeGreaterThan(20)
  })

  it('правило объявлено ровно в одном файле проекта', () => {
    const offenders = files
      .filter((file) => /(?:export\s+)?const\s+releaseResponseBody\b/.test(stripComments(read(file))))
      .map(relative)

    expect(offenders).toEqual(['server/http/releaseResponseBody.ts'])
  })

  it('общий модуль правила не помечен `server-only` — его тянет payload.config', () => {
    const code = read(join(SRC, 'server', 'http', 'releaseResponseBody.ts'))

    expect(code).not.toMatch(/^\s*import\s+'server-only'/m)
  })

  it('ни один серверный клиент не выбрасывает ответ, не прочитав тело', () => {
    const offenders: string[] = []

    for (const file of serverFiles) {
      const code = stripComments(read(file))

      // Переменные-ответы: то, что пришло из `fetch` (или клиента поверх него).
      const responseVars = new Set<string>()
      for (const match of code.matchAll(
        /\b(\w+)\s*=\s*await\s+(?:fetchYandexFile|yandexFetch|fetchImpl|fetch)\b/g,
      )) {
        responseVars.add(match[1] as string)
      }

      for (const name of responseVars) {
        for (const match of code.matchAll(new RegExp(`!${name}\\.ok`, 'g'))) {
          const branch = branchAfter(code, match.index)
          const readsBody = new RegExp(`${name}\\.(?:text|json|arrayBuffer|blob)\\(`).test(branch)
          const releases = branch.includes(`releaseResponseBody(${name})`)
          if (!readsBody && !releases) {
            offenders.push(`${relative(file)} → ${name}`)
          }
        }
      }
    }

    expect(offenders).toEqual([])
  })
})

/* ─────────────── 5. секрет клиента читается по требованию ─────────────── */

describe('#1265 — ключ шлюза читается по требованию, а не на импорте', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    delete process.env.SARAFAN_GATEWAY_KEY
  })

  it('ключ не захватывается в константу на импорте', () => {
    const offenders = files
      .filter((file) =>
        /(?:^|\n)\s*(?:export\s+)?const\s+\w+\s*=\s*process\.env\.SARAFAN_GATEWAY_KEY/.test(
          stripComments(read(file)),
        ),
      )
      .map(relative)

    expect(offenders).toEqual([])
  })

  it('появление ключа видно сразу — без перезапуска процесса', async () => {
    delete process.env.SARAFAN_GATEWAY_KEY
    const { isGatewayConfigured } = await import('@/server/integrations/vk-gateway')

    expect(isGatewayConfigured()).toBe(false)

    process.env.SARAFAN_GATEWAY_KEY = 'late-key'

    expect(isGatewayConfigured()).toBe(true)
  })
})
