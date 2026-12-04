import { createReadStream } from 'fs'
import path from 'path'

import { readNonNegativeIntEnv, readPositiveIntEnv } from '@/utilities/env'

import { yandexDownloadTimeoutMs, yandexTrashRetentionDays } from './yandex-disk-config'

/** Базовый адрес API Яндекс.Диска. Живёт здесь, а не в каждом клиенте отдельно. */
export const YANDEX_DISK_API_BASE = 'https://cloud-api.yandex.net/v1/disk'
const API_BASE = YANDEX_DISK_API_BASE

// Числа конфигурации — через канон разбора чисел из env (`utilities/env.ts`).
// Раньше стояло `Number(process.env.X || D)`: это разбор строки, а не проверка
// числа, и мусор в переменной превращался в `NaN` и проходил насквозь. Для
// этого клиента отказ был не «не работает», а «работает наоборот»:
//   - `NaN` в таймауте → `setTimeout(fn, NaN)` срабатывает через 1 мс (замер:
//     `TimeoutNaNWarning`, «Timeout duration was set to 1») → **все** запросы к
//     Я.Диску обрываются мгновенно;
//   - `NaN` в числе повторов → цикл `for (attempt = 0; attempt <= NaN; …)`
//     не выполняется **ни разу** → запрос не уходит вообще, а наружу уходит
//     ошибка «request failed — Unknown error» (то есть врёт);
//   - `NaN` в паузе → пауза 0 мс → повторы идут без интервала.
//
// Формы разные и не взаимозаменяемые: число повторов и пауза допускают `0`
// («без повторов» / «без паузы» — осмысленные значения), таймаут — нет.
const DEFAULT_TIMEOUT_MS = readPositiveIntEnv('YANDEX_DISK_TIMEOUT_MS', 15000)
const DEFAULT_RETRIES = readNonNegativeIntEnv('YANDEX_DISK_RETRIES', 2)
const DEFAULT_BACKOFF_MS = readNonNegativeIntEnv('YANDEX_DISK_BACKOFF_MS', 400)

export class YandexDiskError extends Error {
  status: number
  body?: string

  constructor(message: string, status: number, body?: string) {
    super(message)
    this.name = 'YandexDiskError'
    this.status = status
    this.body = body
  }
}

const getYandexErrorCode = (body?: string) => {
  if (!body) return null
  try {
    const parsed = JSON.parse(body) as { error?: string }
    return parsed?.error || null
  } catch {
    return null
  }
}

export const getYandexErrorFromResponse = (error: YandexDiskError) => getYandexErrorCode(error.body)

/**
 * Ответ маршрута на отказ Яндекс.Диска — **одно место**.
 *
 * **Зачем.** Разбор ошибки Диска в JSON-ответ был написан **пять раз** — и
 * разошёлся на **три разных вида**:
 *
 * ```ts
 * // 1. download / preview / list-actions — базовый вид:
 * if (error instanceof YandexDiskError) {
 *   return Response.json({ error: error.message, details: error.body }, { status: error.status })
 * }
 * return Response.json({ error: (error as Error).message }, { status: 500 })
 *
 * // 2. home-carousel/disk-images — тот же вид, но статус Диска с запасным 502:
 * return Response.json({ error: error.message, details: error.body }, { status: error.status || 502 })
 *
 * // 3. yadisk/upload — тот же вид плюс код ошибки Диска:
 * return Response.json({ error: error.message, details: error.body, code: … }, { status: error.status })
 * ```
 *
 * Пять копий одного правила — пять мест, где оно может разойтись дальше:
 * поменяется форма `details`, потеряется запасной `502`, забудется `code` в
 * `upload` — и оператор на одном маршруте получит отказ, которого на
 * остальных нет.
 *
 * **Что здесь общего, а что остаётся на месте.** Общее — **вид ответа**:
 * `{ error, details }` для ошибки Диска и `{ error }` + `500` для любой
 * другой. Различия контуров выражены **явными параметрами** и остаются
 * прежними:
 *
 * | Параметр | Кто пользуется | Что означает |
 * |---|---|---|
 * | `fallbackStatus` | `home-carousel/disk-images` | статус Диска, если его нет |
 * | `withCode` | `yadisk/upload` | добавить в тело код ошибки Диска |
 * | `unknown: 'rethrow'` | `home-carousel/disk-images` (GET) | ошибка **не** из Диска — пробросить наружу, а не отдать 500 |
 *
 * **Поведение не меняется:** тело ответа, код и порядок веток прежние.
 */
export type YandexDiskErrorResponseOptions = {
  /** Статус, если у ошибки Диска нет своего (`error.status || fallbackStatus`). */
  fallbackStatus?: number
  /** Добавить в тело `code` — код ошибки Диска (`getYandexErrorFromResponse`). */
  withCode?: boolean
  /** Что делать с ошибкой НЕ из Диска: `respond` — отдать 500 (по умолчанию), `rethrow` — пробросить. */
  unknown?: 'respond' | 'rethrow'
}

export const yandexDiskErrorResponse = (
  error: unknown,
  options: YandexDiskErrorResponseOptions = {},
): Response => {
  const { fallbackStatus, withCode = false, unknown = 'respond' } = options

  if (error instanceof YandexDiskError) {
    const body: Record<string, unknown> = { error: error.message, details: error.body }
    if (withCode) body.code = getYandexErrorFromResponse(error)
    const status = fallbackStatus === undefined ? error.status : error.status || fallbackStatus
    return Response.json(body, { status })
  }

  if (unknown === 'rethrow') throw error
  return Response.json({ error: (error as Error).message }, { status: 500 })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const shouldRetryStatus = (status: number) => {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

/**
 * Фабрика тела запроса.
 *
 * Нужна там, где тело **нельзя переиграть**: файловый поток, который уже отдан
 * в сокет, второй раз в `fetch` не принимается. Фабрика вызывается на каждой
 * попытке и обязана вернуть СВЕЖЕЕ тело.
 */
type BodyFactory = () => BodyInit

/**
 * Закрывает поток, если тело оказалось читаемым потоком Node.
 *
 * Поток, который не дочитали (обрыв сети, отказ по таймауту), остаётся
 * открытым: файловый дескриптор висит до сборки мусора. И он же непригоден
 * для повтора — поэтому закрыть надо ДО следующей попытки.
 */
const destroyBody = (body: unknown) => {
  if (body && typeof (body as { destroy?: unknown }).destroy === 'function') {
    try {
      ;(body as { destroy: () => void }).destroy()
    } catch {
      // Закрытие уже уничтоженного потока — не ошибка.
    }
  }
}

/**
 * Освобождает тело ответа, который мы **выбрасываем**.
 *
 * **Почему это не «мелочь».** Тело `Response`, которое не прочитано, **держит
 * сокет занятым**: в Node `fetch` (undici) ответ живёт, пока тело не дочитано
 * или не отменено. Раньше ответ с повторяемым статусом (408/429/500/502/503/504)
 * просто выбрасывался — и вместе с ним оставалось **одно занятое соединение** с
 * Диском на каждое повторение. Чем больше повторов, тем больше занятых сокетов,
 * а когда пул исчерпан, следующие запросы к Диску встают в очередь (и висят).
 * То есть отказ Диска — ровно та ситуация, в которой клиент повторяет, — хуже
 * всего и подводит сам клиент.
 *
 * **Что меняется.** Ровно одно: выбрасываемый ответ **освобождается**. Счёт
 * повторов, паузы, адреса, методы и вид ответа наружу — прежние.
 */
const releaseResponseBody = async (res: Response): Promise<void> => {
  try {
    if (res.body) {
      await res.body.cancel()
      return
    }
    // Ответ без тела (204/HEAD) — освобождать нечего, но «съесть» его всё равно
    // нужно: иначе он остаётся непрочитанным.
    await res.arrayBuffer()
  } catch {
    // Тело уже недоступно (уже прочитано или оборвано) — освобождать нечего.
  }
}

/**
 * Запрос к Яндекс.Диску с таймаутом и повтором.
 *
 * **Тело, которое нельзя переиграть, передаётся фабрикой, а не готовым
 * значением.** Раньше тело (файловый поток) клалось в `init` один раз, и на
 * второй попытке `fetch` получал УЖЕ ПРОЧИТАННЫЙ поток и бросал
 * «Response body object should not be disturbed or locked» — то есть:
 *
 *  - повтор фактически НЕ происходил (запрос до сервера не доходил);
 *  - настоящая причина сбоя (обрыв сети) терялась — в лог уходила ошибка
 *    про «disturbed body»;
 *  - поток оставался незакрытым (висящий файловый дескриптор).
 *
 * Замер 01.12 (реальный `fetch` + локальный сервер, файл 4096 Б): было —
 * 1 запрос до сервера, попытки 2 и 3 падали на «disturbed body»; стало —
 * 2 запроса, второй ушёл с полными 4096 Б, ответ 200.
 */
const withRetry = async (
  url: string,
  init: RequestInit,
  operation: string,
  createBody?: BodyFactory,
) => {
  let lastError: unknown = null

  for (let attempt = 0; attempt <= DEFAULT_RETRIES; attempt += 1) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)

    // Тело-файл нельзя переиграть → на каждой попытке берём СВЕЖЕЕ.
    //
    // Фабрика тела — **часть попытки**, и её сбой (нет файла, нет прав на
    // чтение) — это сбой той же операции. Раньше фабрика стояла ВНЕ try/catch,
    // и ошибка уходила наружу сырым `ENOENT: no such file or directory` — без
    // слова «upload» и без указания, что именно сломалось: оператор видел
    // текст Node, а не причину отказа клиента. Теперь причина доезжает в том
    // же виде, что и сетевой сбой (см. конец функции).
    let body: BodyInit | null | undefined
    try {
      body = createBody ? createBody() : init.body
    } catch (error) {
      clearTimeout(timeout)
      const cause = error instanceof Error ? error.message : String(error ?? 'Unknown error')
      throw new YandexDiskError(`${operation}: request failed — ${cause}`, 0, cause)
    }

    try {
      const res = await fetch(url, {
        ...init,
        body,
        signal: controller.signal,
      })
      clearTimeout(timeout)

      if (res.ok) {
        return res
      }

      // Ответ без повтора: поток уже отправлен, но закрыть его не помешает.
      destroyBody(body)

      if (!shouldRetryStatus(res.status) || attempt === DEFAULT_RETRIES) {
        return res
      }

      // Ответ, который мы выбрасываем, — освобождаем. Иначе он держит сокет
      // занятым (см. `releaseResponseBody`), и каждый повтор оставлял бы после
      // себя одно занятое соединение с Диском.
      await releaseResponseBody(res)
    } catch (error) {
      clearTimeout(timeout)
      destroyBody(body)
      lastError = error
      if (attempt === DEFAULT_RETRIES) {
        break
      }
    }

    const backoff = DEFAULT_BACKOFF_MS * 2 ** attempt
    await sleep(backoff)
  }

  // Причину — в само сообщение, а не только в `body`. Раньше она жила только в
  // `body`, а вызывающий писал в лог и в `yandexError` именно `message`
  // («Yandex Disk upload: request failed») — то есть настоящая причина
  // («fetch failed», «ENOTFOUND», «диск недоступен») до оператора не доходила
  // вовсе. Ровно тот класс, что канон называет «исключение, которое глотает
  // ошибку молча».
  const message = lastError instanceof Error ? lastError.message : String(lastError ?? 'Unknown error')
  throw new YandexDiskError(`${operation}: request failed — ${message}`, 0, message)
}

/**
 * Текст отказа «токен Диска не задан» — **объявлен в одном файле проекта**.
 *
 * **Почему это отдельная константа, а не просто строка в `getHeaders`.**
 * Ошибку рождает клиент, а **узнавать** её приходится в маршрутах: без токена
 * админский маршрут должен тихо откатиться на список медиа, а не упасть в 500.
 * Связка «клиент бросил ↔ маршрут узнал» держалась на ТЕКСТЕ ошибки, и этот текст
 * был написан **в двух файлах** (`app/api/home-carousel/disk-images/route.ts` —
 * копия предиката, и сам клиент). Правка текста в клиенте (например, «is not
 * set» вместо «is not configured») молча ломала распознавание: вместо тихого
 * отката админка получала 500, и никто бы не узнал почему.
 *
 * Теперь **распознаёт сам клиент** (`isYandexDiskTokenMissing`), а маршрут берёт
 * его готовым.
 */
export const YANDEX_DISK_TOKEN_MISSING = 'YANDEX_DISK_TOKEN is not configured'

/**
 * Отказ «токен Диска не задан» — распознавание **по правилу клиента**.
 *
 * Форма отказа прежняя: обычный `Error` с тем же текстом (его показывают
 * оператору и маршруты), меняется только то, где живёт правило распознавания.
 */
export const isYandexDiskTokenMissing = (error: unknown): boolean =>
  error instanceof Error && error.message.includes(YANDEX_DISK_TOKEN_MISSING)

const getHeaders = () => {
  const token = process.env.YANDEX_DISK_TOKEN
  if (!token) {
    throw new Error(YANDEX_DISK_TOKEN_MISSING)
  }

  return {
    Authorization: `OAuth ${token}`,
  }
}

/**
 * Единая точка HTTP к Яндекс.Диску: авторизация + таймаут + повтор.
 *
 * Раньше галерея (`yandex-disk-gallery.ts`) ходила в Диск **в обход** этого
 * места: свой `API_BASE`, свой `getToken()` и сырой `fetch` — без таймаута и
 * без повтора. Итог: зависшее соединение с Диском висело бесконечно (SSR
 * ждал), а разовый сетевой сбой ронял галерею там, где остальные вызовы
 * Диска спокойно переживали его повтором.
 *
 * **Теперь это действительно единственная точка входа для API Диска.**
 * Раньше `yandexFetch` пользовался ровно один вызывающий (галерея), а все
 * остальные вызовы модуля писали `withRetry(url, { headers: getHeaders() }, …)`
 * **вручную** — то есть «клиент Диска» был размазан по модулю: правило «токен
 * подставляется и имеет приоритет над заголовком вызывающего» гарантировалось
 * только галерее, а остальные двенадцать мест получали заголовок обходным
 * путём. Теперь все они идут через `yandexFetch` — адреса, методы, таймаут,
 * повтор и заголовок прежние, меняется только то, где они берутся.
 *
 * Исключение — **presigned-загрузка** (`uploadLocalFileToYandex`): её адрес уже
 * подписан, и OAuth-заголовок туда **не нужен** (и не должен утекать на чужой
 * хост). Поэтому она зовёт нижний уровень `withRetry` напрямую.
 *
 * Текст ошибки про отсутствующий токен остаётся прежним
 * ('YANDEX_DISK_TOKEN is not configured'), чтобы вызывающие, которые показывают
 * `err.message`, отдавали ровно то же сообщение.
 */
export const yandexFetch = async (
  url: string,
  init: RequestInit,
  operation: string,
  createBody?: BodyFactory,
): Promise<Response> => {
  // Заголовки собираем через `Headers`, а не разбросом объекта: у экземпляра
  // `Headers` нет собственных перечислимых свойств, и `{...init.headers}`
  // молча ПОТЕРЯЛ бы заголовки вызывающего. Токен имеет приоритет над
  // заголовком вызывающего — иначе можно было бы подсунуть свой.
  const headers = new Headers(init.headers)
  headers.set('Authorization', getHeaders().Authorization)
  return withRetry(url, { ...init, headers }, operation, createBody)
}

/**
 * Скачать файл с Диска по presigned-ссылке — **с таймаутом на ожидание ответа**.
 *
 * **Почему отдельная функция, а не `yandexFetch`.** `yandexFetch` — это клиент
 * **API** Диска: он подставляет OAuth-заголовок. Скачивание файла идёт по
 * presigned-ссылке (`resources/download` → `href`), и такой заголовок там не
 * нужен. Но «клиент внешнего сервиса — один» здесь означает и другое: **у
 * скачивания должен быть предел ожидания**, как у любого обращения к внешнему
 * сервису.
 *
 * **Что было.** Три места ходили к Диску «сырым» `fetch` без предела ожидания:
 * `app/yadisk-api/preview/route.ts`, `app/api/home-carousel/disk-images/route.ts`
 * и `app/api/media/file/[id]/route.ts` (публичный прокси всех картинок сайта).
 * Зависшее соединение держало HTTP-запрос открытым до системных дефолтов Node
 * (≈5 минут на заголовки и на тело) — то есть вместо ответа оператор (или
 * посетитель) получал висящую загрузку, а воркер Next ждал. AGENTS.md уже
 * фиксировал ровно этот класс для «второго клиента Диска» («зависшее соединение
 * держало SSR-запрос бесконечно») — эти три места остались вне клиента.
 *
 * **Что именно ограничено.** Только **ожидание ответа** (до первого байта):
 * как только ответ начался, таймер снят и тело отдаётся как есть. Обрезать
 * передачу файла по времени нельзя — большой файл на медленной линии имеет
 * право идти дольше, и «таймаут на всё тело» обрезал бы картинку на полпути
 * (то есть тихо отдал бы битый файл вместо явной ошибки).
 *
 * Поведение успешного пути прежнее: те же адреса, тот же метод, тот же ответ.
 * Поведение отказного пути прежнее: ошибка уходит вызывающему (как ошибка сети
 * сегодня), разница — в том, что «ждать вечно» больше нельзя.
 */
export const fetchYandexFile = async (href: string): Promise<Response> => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), yandexDownloadTimeoutMs())
  try {
    const res = await fetch(href, { signal: controller.signal })
    // Ответ пришёл — дальше тело не ограничиваем (см. шапку функции).
    clearTimeout(timeout)
    return res
  } catch (error) {
    clearTimeout(timeout)
    throw error
  }
}

const getBasePath = () => {
  const base = process.env.YANDEX_DISK_BASE_PATH || '/'
  if (base === '/') return '/'
  return base.startsWith('/') ? base : `/${base}`
}

const normalizePath = (path: string) => {
  const cleaned = path.startsWith('/') ? path : `/${path}`
  return cleaned === '/' ? '' : cleaned
}

export const resolveDiskPath = (path = '/') => {
  const base = getBasePath()
  const suffix = normalizePath(path)

  if (base === '/') return suffix || '/'
  if (!suffix) return base
  if (suffix === base || suffix.startsWith(`${base}/`)) return suffix

  return `${base}${suffix}`
}

/**
 * Нормализация пути Яндекс.Диска из внешнего ввода: снимает префиксы
 * `disk:`/`app:`/`urn:` (и ведущий слеш перед ними), чтобы дальше работать с
 * обычным путём.
 *
 * **Одна реализация на весь проект.** Копии этой функции жили в шести файлах:
 * `server/endpoints/yadisk/list-actions.ts`, `server/endpoints/yadisk/upload.ts`,
 * `app/yadisk-api/{usage,preview,download}/route.ts` и
 * `app/api/home-carousel/disk-images/route.ts`. Правило «как выглядит путь
 * Диска» должно меняться в одном месте — иначе копии разъезжаются, и маршрут
 * начинает искать файл по другому адресу, чем соседний (ровно тот класс, что
 * закрыт консолидацией проверки роли и загрузки документа по id).
 *
 * Не-строка (например, число в `paths[]` от клиента) даёт пустую строку, а не
 * исключение: раньше такое значение роняло маршрут в 500.
 */
export const normalizeApiPath = (value: string): string => {
  const raw = typeof value === 'string' ? value : ''
  let targetPath = raw.trim()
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

export const listYandexDisk = async (path = '/') => {
  const limit = 200
  const maxItems = 5000
  let offset = 0
  let mergedItems: unknown[] = []
  let baseResponse: Record<string, unknown> | null = null

  while (offset < maxItems) {
    const url = new URL(`${API_BASE}/resources`)
    url.searchParams.set('path', resolveDiskPath(path))
    url.searchParams.set('limit', String(limit))
    url.searchParams.set('offset', String(offset))
    url.searchParams.set('preview_size', 'XL')
    url.searchParams.set('preview_crop', 'true')
    url.searchParams.set(
      'fields',
      [
        '_embedded.items.path',
        '_embedded.items.name',
        '_embedded.items.type',
        '_embedded.items.preview',
        '_embedded.items.mime_type',
        '_embedded.items.size',
        '_embedded.items.created',
        '_embedded.items.modified',
        '_embedded.items.resource_id',
        '_embedded.total',
        'path',
        'name',
        'type',
      ].join(','),
    )

    const res = await yandexFetch(url.toString(), {}, 'Yandex Disk list')
    if (!res.ok) {
      const body = await res.text()
      throw new YandexDiskError(`Yandex Disk list failed: ${res.status}`, res.status, body)
    }

    const page = (await res.json()) as Record<string, unknown>
    if (!baseResponse) baseResponse = page
    const embedded = (page._embedded || {}) as { items?: unknown[]; total?: number }
    const items = embedded.items || []
    mergedItems = mergedItems.concat(items)

    const total = Number(embedded.total || 0)
    if (items.length < limit) break
    if (total > 0 && mergedItems.length >= total) break
    offset += limit
  }

  const safeBase = baseResponse || {}
  const safeEmbedded = (safeBase._embedded || {}) as Record<string, unknown>
  return {
    ...safeBase,
    _embedded: {
      ...safeEmbedded,
      items: mergedItems.slice(0, maxItems),
      total: Number(safeEmbedded.total || mergedItems.length),
    },
  }
}

type YandexDiskListItem = {
  path?: string
  name?: string
  type?: 'dir' | 'file'
  created?: string
  modified?: string
  resource_id?: string
}

type CleanupItemError = {
  path: string
  status?: number
  code?: string | null
  message: string
}

type CleanupYandexTrashOptions = {
  onItemError?: (details: CleanupItemError) => void
}

export const listYandexDiskFolder = async (path = '/', offset = 0, limit = 200) => {
  const url = new URL(`${API_BASE}/resources`)
  url.searchParams.set('path', resolveDiskPath(path))
  url.searchParams.set('limit', String(limit))
  url.searchParams.set('offset', String(offset))
  url.searchParams.set(
    'fields',
    [
      '_embedded.items.path',
      '_embedded.items.name',
      '_embedded.items.type',
      '_embedded.items.created',
      '_embedded.items.modified',
      '_embedded.items.resource_id',
      '_embedded.total',
    ].join(','),
  )

  const res = await yandexFetch(url.toString(), {}, 'Yandex Disk list folder')
  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk list failed: ${res.status}`, res.status, body)
  }

  return res.json() as Promise<{
    _embedded?: {
      items?: YandexDiskListItem[]
      total?: number
    }
  }>
}

export const cleanupYandexTrash = async (
  trashPath = '/.trash',
  retentionDays = yandexTrashRetentionDays(),
  options?: CleanupYandexTrashOptions,
) => {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000
  const limit = 200
  let offset = 0

  try {
    await ensureYandexPath(trashPath)
  } catch (error) {
    if (error instanceof YandexDiskError && error.status === 404) {
      return
    }
    throw error
  }

  // СНАЧАЛА собираем протухшее, ПОТОМ удаляем.
  //
  // Список корзины — OFFSET-страница (`offset`/`limit` в API Я.Диска), и мы
  // удаляем из него элементы, которые сами же обходим. Удалённый элемент
  // сдвигает список, поэтому следующий OFFSET-шаг начинается правее, и часть
  // протухшего не вычищалась — «хвост» корзины жил дольше срока.
  //
  // Теперь обход идёт по НЕИЗМЕНЯЕМОМУ списку, а удаление — отдельным шагом.
  const expiredPaths: string[] = []

  while (true) {
    let data: Awaited<ReturnType<typeof listYandexDiskFolder>>
    try {
      data = await listYandexDiskFolder(trashPath, offset, limit)
    } catch (error) {
      if (error instanceof YandexDiskError && error.status === 404) {
        break
      }
      throw error
    }
    const items = data?._embedded?.items || []
    if (!items.length) break

    for (const item of items) {
      const timestamp = item.modified || item.created
      if (!timestamp || !item.path) continue
      const date = new Date(timestamp)
      if (Number.isNaN(date.getTime())) continue
      if (date.getTime() < cutoff) {
        expiredPaths.push(item.path)
      }
    }

    if (items.length < limit) break
    offset += limit
  }

  for (const path of expiredPaths) {
    try {
      await deleteYandexResource(path)
    } catch (error) {
      if (error instanceof YandexDiskError) {
        const code = getYandexErrorFromResponse(error)
        // Deleted or missing objects in trash should not spam logs.
        if (error.status === 404 && code === 'DiskNotFoundError') {
          continue
        }
      }

      if (options?.onItemError) {
        const status = error instanceof YandexDiskError ? error.status : undefined
        const code = error instanceof YandexDiskError ? getYandexErrorFromResponse(error) : null
        options.onItemError({
          path,
          status,
          code,
          message: error instanceof Error ? error.message : 'Unknown cleanup error',
        })
      }
    }
  }
}

const resolveResourcePathOrId = (pathOrId: string) => {
  if (pathOrId.startsWith('urn:') || pathOrId.startsWith('disk:')) {
    return pathOrId
  }
  if (!pathOrId.startsWith('/')) {
    return pathOrId
  }
  return resolveDiskPath(pathOrId)
}

export const getYandexResource = async (pathOrId: string, fields?: string[]) => {
  const url = new URL(`${API_BASE}/resources`)
  url.searchParams.set('path', resolveResourcePathOrId(pathOrId))
  if (fields?.length) {
    url.searchParams.set('fields', fields.join(','))
  }

  const res = await yandexFetch(url.toString(), {}, 'Yandex Disk get resource')
  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk get resource failed: ${res.status}`, res.status, body)
  }

  return res.json() as Promise<{
    path?: string
    name?: string
    resource_id?: string
    public_key?: string
    public_url?: string
    sha256?: string
    md5?: string
    file?: string
    preview?: string
    mime_type?: string
    size?: number
  }>
}

export const publishYandexResource = async (path: string) => {
  const url = new URL(`${API_BASE}/resources/publish`)
  url.searchParams.set('path', resolveDiskPath(path))

  const res = await yandexFetch(
    url.toString(),
    {
      method: 'PUT',
    },
    'Yandex Disk publish',
  )

  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk publish failed: ${res.status}`, res.status, body)
  }

  return true
}

const createYandexFolderFull = async (fullPath: string) => {
  const url = new URL(`${API_BASE}/resources`)
  url.searchParams.set('path', fullPath)

  const res = await yandexFetch(
    url.toString(),
    {
      method: 'PUT',
    },
    'Yandex Disk create folder',
  )

  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk create folder failed: ${res.status}`, res.status, body)
  }

  return true
}

export const createYandexFolder = async (path: string) => {
  return createYandexFolderFull(resolveDiskPath(path))
}

export const ensureYandexPath = async (path = '/') => {
  const fullPath = resolveDiskPath(path)
  const parts = fullPath.split('/').filter(Boolean)
  let current = ''

  for (const part of parts) {
    current += `/${part}`
    try {
      await createYandexFolderFull(current)
    } catch (error) {
      if (error instanceof YandexDiskError) {
        const code = getYandexErrorFromResponse(error)
        if (code === 'DiskPathPointsToExistentDirectoryError' || code === 'DiskPathExistsError') {
          continue
        }
      }
      throw error
    }
  }
}

export const deleteYandexResource = async (path: string) => {
  const url = new URL(`${API_BASE}/resources`)
  url.searchParams.set('path', resolveResourcePathOrId(path))
  url.searchParams.set('permanently', 'true')

  const res = await yandexFetch(
    url.toString(),
    {
      method: 'DELETE',
    },
    'Yandex Disk delete',
  )

  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk delete failed: ${res.status}`, res.status, body)
  }

  return true
}

export const moveYandexResource = async (from: string, to: string) => {
  const url = new URL(`${API_BASE}/resources/move`)
  url.searchParams.set('from', resolveDiskPath(from))
  url.searchParams.set('path', resolveDiskPath(to))

  const res = await yandexFetch(
    url.toString(),
    {
      method: 'POST',
    },
    'Yandex Disk move',
  )

  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk move failed: ${res.status}`, res.status, body)
  }

  return true
}

export const copyYandexResource = async (from: string, to: string) => {
  const url = new URL(`${API_BASE}/resources/copy`)
  url.searchParams.set('from', resolveDiskPath(from))
  url.searchParams.set('path', resolveDiskPath(to))

  const res = await yandexFetch(
    url.toString(),
    {
      method: 'POST',
    },
    'Yandex Disk copy',
  )

  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk copy failed: ${res.status}`, res.status, body)
  }

  return true
}

export const getUploadUrl = async (path: string, overwrite = true) => {
  const url = new URL(`${API_BASE}/resources/upload`)
  url.searchParams.set('path', resolveDiskPath(path))
  url.searchParams.set('overwrite', overwrite ? 'true' : 'false')

  const res = await yandexFetch(url.toString(), {}, 'Yandex Disk upload URL')
  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk upload URL failed: ${res.status}`, res.status, body)
  }

  return res.json()
}

export const getDownloadUrl = async (path: string) => {
  const url = new URL(`${API_BASE}/resources/download`)
  url.searchParams.set('path', resolveDiskPath(path))

  const res = await yandexFetch(url.toString(), {}, 'Yandex Disk download URL')
  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk download URL failed: ${res.status}`, res.status, body)
  }

  return res.json() as Promise<{ href?: string; method?: string; templated?: boolean }>
}

export const getPublicDownloadUrl = async (publicKey: string, path?: string) => {
  const url = new URL(`${API_BASE}/public/resources/download`)
  url.searchParams.set('public_key', publicKey)
  if (path) {
    url.searchParams.set('path', path)
  }

  const res = await yandexFetch(
    url.toString(),
    {},
    'Yandex Disk public download URL',
  )
  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk public download URL failed: ${res.status}`, res.status, body)
  }

  return res.json() as Promise<{ href?: string; method?: string; templated?: boolean }>
}

export const getPublicResource = async (publicKey: string, fields?: string[], path?: string) => {
  const url = new URL(`${API_BASE}/public/resources`)
  url.searchParams.set('public_key', publicKey)
  if (path) {
    url.searchParams.set('path', path)
  }
  if (fields?.length) {
    url.searchParams.set('fields', fields.join(','))
  }

  const res = await yandexFetch(url.toString(), {}, 'Yandex Disk public resource')
  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk public resource failed: ${res.status}`, res.status, body)
  }

  return res.json() as Promise<{
    path?: string
    name?: string
    public_key?: string
    public_url?: string
    sha256?: string
    md5?: string
    file?: string
    preview?: string
    mime_type?: string
    size?: number
  }>
}

export const uploadLocalFileToYandex = async (sourcePath: string, targetPath: string) => {
  const dir = path.posix.dirname(targetPath)
  if (dir && dir !== '.') {
    await ensureYandexPath(dir)
  }

  const upload = await getUploadUrl(targetPath)
  if (!upload?.href) {
    throw new Error('Yandex Disk upload URL is missing')
  }

  // Presigned-ссылка уже подписана: OAuth-заголовок туда не нужен (и не должен
  // утекать на сторонний хост), поэтому нижний уровень повтора зовётся напрямую.
  const res = await withRetry(
    upload.href,
    {
      method: 'PUT',
      duplex: 'half',
    } as RequestInit & { duplex: 'half' },
    'Yandex Disk upload',
    // Файловый поток переиграть нельзя → на каждой попытке открываем новый.
    // Иначе повтор ушёл бы с уже прочитанным телом (fetch бросает «body should
    // not be disturbed or locked»), и настоящего повтора не было бы вовсе.
    () => createReadStream(sourcePath) as unknown as BodyInit,
  )

  if (!res.ok) {
    const body = await res.text()
    throw new YandexDiskError(`Yandex Disk upload failed: ${res.status}`, res.status, body)
  }

  return true
}
