/**
 * VK Gateway (SARAFAN) — read-only доступ к VK через HTTP-шлюз соседнего проекта.
 *
 * Зачем: VK привязывает user-токен к IP его выпуска, поэтому наши собственные
 * `VK_TOKEN_*` на сервере Гоньбы дают `error 5 (given to another ip)` / банятся.
 * SARAFAN держит рабочие токены + smart-routing/cooldown и исполняет read-запрос
 * СВОИМ токеном со СВОЕГО IP, возвращая сырой VK-payload. Токен наружу не выдаётся.
 * Контракт: setka `docs/GATEWAY.md` (ADR-0007 — читаем sibling напрямую).
 *
 * ⚠️ Запасного пути БОЛЬШЕ НЕТ. Раньше без ключа vk-auto-sync уходил на
 * локальные `VK_TOKEN_*`; их удалили 2026-08-09, чтобы отзыв ключа шлюза
 * действительно отзывал доступ GONBA к VK. Сегодня без `SARAFAN_GATEWAY_KEY`
 * синхронизация громко переходит в error, а не «переключается обратно».
 * Ключ — секрет, только в env (`/etc/gonba/gonba.env`), у владельца SARAFAN.
 *
 * ⚠️ v1 шлюза — READ-ONLY. Запись (wall.post/likes.add/…) шлюз отклоняет (400).
 * Гоньбе запись не нужна — только чтение стен/метаданных.
 */

import { releaseResponseBody } from '@/server/http/releaseResponseBody'
import { readPositiveIntEnv } from '@/utilities/env'

const GATEWAY_URL = (process.env.SARAFAN_GATEWAY_URL || 'https://3931b3fe50ab.vps.myjino.ru').replace(/\/+$/, '')
// Таймаут шлюза — через канон разбора чисел из env (`utilities/env.ts`). Раньше
// стояло `Number(process.env.SARAFAN_GATEWAY_TIMEOUT_MS) || 12000`: отрицательное
// значение (например, `-1`) проходило насквозь, а `AbortSignal.timeout(-1)`
// отменяет запрос **немедленно** — то есть все чтения VK через шлюз падали бы
// с ошибкой сети при живом шлюзе.
const GATEWAY_TIMEOUT_MS = readPositiveIntEnv('SARAFAN_GATEWAY_TIMEOUT_MS', 12000)

/**
 * Ключ шлюза — **по требованию**, а не в константе на импорте.
 *
 * **Почему.** `SARAFAN_GATEWAY_KEY` доставляет комната КАРМАНА
 * (`server/secrets/bootstrap.ts`, он в allowlist `ACCEPTED_SECRET_KEYS`), а
 * vault-recovery наполняет `process.env` в `instrumentation.ts` **уже после того,
 * как модули могли захватить значение в константу**. Раньше здесь стояло
 * `const GATEWAY_KEY = process.env.SARAFAN_GATEWAY_KEY || ''` — то есть **одна и та
 * же переменная в проекте читалась двумя способами**: три соседних места
 * (`collections/VkAutoSync/index.ts`, `app/api/vk-auto-sync/trigger/route.ts`,
 * `server/integrations/vk-auto-sync.ts`) читали её по требованию, а клиент — держал
 * константу. Расхождение было неочевидным и дорогим: маршрут говорил «ключ есть»
 * (живое значение), клиент — «ключа нет» (константа), то есть источник создавался,
 * а синк падал с «SARAFAN_GATEWAY_KEY не задан» до перезапуска процесса: модуль
 * закеширован, перечитывания не будет.
 *
 * На боевом раскладе (env задан до старта процесса) поведение прежнее.
 */
const gatewayKey = (): string => process.env.SARAFAN_GATEWAY_KEY || ''

/** Задан ли ключ шлюза. Без него VK-чтение невозможно вовсе — см. шапку файла. */
export function isGatewayConfigured(): boolean {
  return Boolean(gatewayKey())
}

/** Доменная VK-ошибка, вернувшаяся через шлюз (`{ ok:false, error }`) — это ДАННЫЕ,
 *  не сбой сети: закрытая стена, удалённый объект и т.п. Отличаем от сетевых сбоев. */
export class VkGatewayVkError extends Error {
  code: number
  constructor(code: number, msg: string) {
    super(`VK error ${code}: ${msg}`)
    this.code = code
  }
}

type GatewayResponse<T> = { ok: true; response: T } | { ok: false; error: { error_code: number; error_msg: string } }

/**
 * Исполнить read-метод VK через универсальную дверь шлюза `POST /api/gateway/call`.
 * Возвращает сырой VK-payload метода (`response`). Токен/версию API подставляет сам
 * шлюз — здесь только функциональные params (owner_id/group_ids/…), без access_token/v.
 *
 * Бросает:
 *  - `VkGatewayVkError` — VK вернул доменную ошибку (`{ok:false}`);
 *  - обычный `Error` — сеть/таймаут, 401 (неверный ключ), 429 (квота, с Retry-After
 *    в тексте), 503 (шлюз выключен / нет живого токена). Вызывающий сам решает,
 *    ретраить или пометить прогон ошибкой.
 */
export async function gatewayCall<T = unknown>(
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const key = gatewayKey()
  if (!key) throw new Error('SARAFAN_GATEWAY_KEY не задан')

  let res: Response
  try {
    res = await fetch(`${GATEWAY_URL}/api/gateway/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    })
  } catch (err) {
    throw new Error(`VK Gateway недоступен (${method}): ${(err as Error)?.message || 'network'}`)
  }

  // Ответ, который мы выбрасываем, — **освобождаем**: непрочитанное тело держит
  // сокет занятым (см. `server/http/releaseResponseBody.ts`). Для шлюза это худший
  // случай: 401 (неверный/протухший ключ) и 503 (шлюз выключен) — **штатные** режимы
  // отказа, то есть утечка повторялась бы на каждом вызове в цикле автосинка.
  // Тексты отказов и порядок веток — прежние.
  if (res.status === 429) {
    const retry = res.headers.get('retry-after') || '?'
    await releaseResponseBody(res)
    throw new Error(`VK Gateway: превышена квота (429), Retry-After=${retry}s`)
  }
  if (res.status === 401) {
    await releaseResponseBody(res)
    throw new Error('VK Gateway: неверный ключ (401)')
  }
  if (res.status === 503) {
    await releaseResponseBody(res)
    throw new Error('VK Gateway: недоступен / нет живого токена (503)')
  }
  if (!res.ok) {
    await releaseResponseBody(res)
    throw new Error(`VK Gateway HTTP ${res.status} (${method})`)
  }

  let data: GatewayResponse<T>
  try {
    data = (await res.json()) as GatewayResponse<T>
  } catch {
    await releaseResponseBody(res)
    throw new Error(`VK Gateway: некорректный JSON (${method})`)
  }

  if (data.ok === false) {
    throw new VkGatewayVkError(data.error?.error_code ?? 0, data.error?.error_msg ?? 'VK error')
  }
  return data.response
}
