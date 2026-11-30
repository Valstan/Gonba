/**
 * Единый in-memory fixed-window rate-limiter проекта.
 *
 * **Почему один модуль, а не два.** До 30.11 в проекте лежали две реализации одного и
 * того же счётчика:
 *   - `server/ugc/rateLimit.ts` → `rateLimit(key, max, windowMs)` → `{ok, retryAfterMs}`;
 *   - `server/rate-limit/inMemory.ts` → `checkRateLimit(key, limit, windowMs)` →
 *     `{allowed, remaining, resetMs, retryAfterSec}`.
 * Считают они одно и то же (окно, N запросов, сброс по истечении окна) и отличались
 * только формой ответа. Две копии — это два места, где одна и та же логика может
 * разойтись, и она **уже разошлась**: в `inMemory.ts` уборщик корзин был привязан к
 * окну **первого** вызова (см. «Уборка корзин» ниже). Теперь реализация одна, а две
 * прежние формы ответа сохранены тонкими обёртками — все вызывающие места продолжают
 * видеть ровно тот же контракт.
 *
 * **Модуль намеренно БЕЗ `import 'server-only'`.** Его тянет `payload.config.ts`
 * (→ `collections/Bookings` → лимит заявок), а этот граф исполняется вне Next-сборки
 * (`payload generate:types`, tsx-скрипты) — `server-only` там не резолвится
 * (`ERR_MODULE_NOT_FOUND`) и роняет CI (`web-quality`). Ровно тот же класс, что
 * закрыт в `utilities/clientIp.ts`.
 *
 * **Уборка корзин — по собственной сроке корзины, а не по окну первого вызова.**
 * В `inMemory.ts` стоял `setInterval`, который создавался на первом вызове и дальше
 * чистил корзины по `windowMs` И ЭТОГО вызова: корзина с бо́льшим окном удалялась,
 * не дожив срока, и лимит сбрасывался раньше времени (тихая дыра в предохранителе).
 * Теперь у каждой корзины свой `resetAt`, а уборка ленивая — по событию. Поведение
 * лимита не зависит от того, кто позвал первым.
 *
 * Горизонтальное масштабирование требует общего стора (Redis) — на MVP не нужен.
 */

type Bucket = { count: number; resetAt: number }

const buckets = new Map<string, Bucket>()
let lastSweep = 0

/** Как часто проходим по карте, вычищая протухшие корзины (не чаще раза в минуту). */
const SWEEP_INTERVAL_MS = 60_000

/** Ленивая уборка протухших корзин, чтобы Map не рос безгранично по уникальным ключам. */
function sweep(now: number): void {
  if (now - lastSweep < SWEEP_INTERVAL_MS) return
  lastSweep = now
  for (const [key, bucket] of buckets) {
    if (now >= bucket.resetAt) buckets.delete(key)
  }
}

export type RateLimitDecision = {
  /** Пропущен ли запрос (false — лимит исчерпан). */
  allowed: boolean
  /** Сколько запросов ещё можно сделать в этом окне (0 — лимит исчерпан). */
  remaining: number
  /** Абсолютное время (мс epoch) сброса окна. */
  resetAt: number
  /** Сколько миллисекунд ждать до сброса (0 — запрос разрешён). */
  retryAfterMs: number
}

/**
 * Единое ядро: снять один «токен» из корзины `key`.
 *
 * Потребление считается сразу (окно открывается первым запросом), поэтому повторный
 * запрос сверх лимита не «сдвигает» окно — как и в обеих прежних реализациях.
 */
export function takeRateLimit(key: string, limit: number, windowMs: number): RateLimitDecision {
  const now = Date.now()
  sweep(now)

  const bucket = buckets.get(key)
  if (!bucket || now >= bucket.resetAt) {
    const resetAt = now + windowMs
    buckets.set(key, { count: 1, resetAt })
    return { allowed: true, remaining: Math.max(0, limit - 1), resetAt, retryAfterMs: 0 }
  }

  if (bucket.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: bucket.resetAt, retryAfterMs: bucket.resetAt - now }
  }

  bucket.count += 1
  return {
    allowed: true,
    remaining: Math.max(0, limit - bucket.count),
    resetAt: bucket.resetAt,
    retryAfterMs: 0,
  }
}

export type RateLimitResult = { ok: boolean; retryAfterMs: number }

/**
 * Форма ответа, которую ждут UGC-предохранители, подпись загрузки и заявки.
 * Поведение — как в прежнем `server/ugc/rateLimit.ts`.
 */
export function rateLimit(key: string, max: number, windowMs: number): RateLimitResult {
  const decision = takeRateLimit(key, max, windowMs)
  return { ok: decision.allowed, retryAfterMs: decision.allowed ? 0 : decision.retryAfterMs }
}

export type CheckRateLimitResult =
  | { allowed: true; remaining: number; resetMs: number }
  | { allowed: false; remaining: 0; resetMs: number; retryAfterSec: number }

/**
 * Форма ответа, которую ждут медиа-прокси и чат.
 * Поведение — как в прежнем `server/rate-limit/inMemory.ts`.
 */
export function checkRateLimit(key: string, limit: number, windowMs: number): CheckRateLimitResult {
  const decision = takeRateLimit(key, limit, windowMs)
  if (decision.allowed) {
    return { allowed: true, remaining: decision.remaining, resetMs: decision.resetAt }
  }
  return {
    allowed: false,
    remaining: 0,
    resetMs: decision.resetAt,
    retryAfterSec: Math.max(1, Math.ceil(decision.retryAfterMs / 1000)),
  }
}
