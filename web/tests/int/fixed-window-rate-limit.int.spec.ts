import { afterEach, describe, expect, it, vi } from 'vitest'

import { checkRateLimit, rateLimit, takeRateLimit } from '@/server/rate-limit/fixedWindow'

/**
 * Единый in-memory rate-limiter проекта.
 *
 * Раньше реализаций было две (`server/ugc/rateLimit.ts` и
 * `server/rate-limit/inMemory.ts`), и в `inMemory.ts` уборщик корзин был привязан к
 * окну **первого** вызова: корзина с бо́льшим окном удалялась, не дожив срока, и
 * лимит сбрасывался раньше времени. Ниже — регрессия именно на это.
 */

const unique = (name: string) => `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

afterEach(() => {
  vi.useRealTimers()
})

describe('takeRateLimit: окно и счётчик', () => {
  it('N запросов проходят, N+1 — отклоняется', () => {
    const key = unique('core')
    expect(takeRateLimit(key, 3, 60_000).allowed).toBe(true)
    expect(takeRateLimit(key, 3, 60_000).allowed).toBe(true)
    expect(takeRateLimit(key, 3, 60_000).allowed).toBe(true)

    const denied = takeRateLimit(key, 3, 60_000)
    expect(denied.allowed).toBe(false)
    expect(denied.remaining).toBe(0)
    expect(denied.retryAfterMs).toBeGreaterThan(0)
  })

  it('remaining считается по остатку окна', () => {
    const key = unique('remaining')
    expect(takeRateLimit(key, 5, 60_000).remaining).toBe(4)
    expect(takeRateLimit(key, 5, 60_000).remaining).toBe(3)
  })

  it('разные ключи — независимые корзины', () => {
    const a = unique('a')
    const b = unique('b')
    expect(takeRateLimit(a, 1, 60_000).allowed).toBe(true)
    expect(takeRateLimit(a, 1, 60_000).allowed).toBe(false)
    expect(takeRateLimit(b, 1, 60_000).allowed).toBe(true)
  })
})

describe('rateLimit: форма ответа UGC-предохранителей', () => {
  it('пропускает до лимита, дальше — отказ с остатком времени', () => {
    const key = unique('ugc')
    expect(rateLimit(key, 2, 60_000)).toEqual({ ok: true, retryAfterMs: 0 })
    expect(rateLimit(key, 2, 60_000)).toEqual({ ok: true, retryAfterMs: 0 })

    const denied = rateLimit(key, 2, 60_000)
    expect(denied.ok).toBe(false)
    expect(denied.retryAfterMs).toBeGreaterThan(0)
  })
})

describe('checkRateLimit: форма ответа медиа-прокси и чата', () => {
  it('остаток и время сброса на месте', () => {
    const key = unique('media')
    const first = checkRateLimit(key, 2, 60_000)
    expect(first.allowed).toBe(true)
    if (first.allowed) {
      expect(first.remaining).toBe(1)
      expect(first.resetMs).toBeGreaterThan(Date.now())
    }

    checkRateLimit(key, 2, 60_000)
    const denied = checkRateLimit(key, 2, 60_000)
    expect(denied.allowed).toBe(false)
    if (!denied.allowed) {
      expect(denied.remaining).toBe(0)
      expect(denied.retryAfterSec).toBeGreaterThan(0)
    }
  })
})

describe('регрессия: уборщик не завязан на окно первого вызова', () => {
  it('корзина с длинным окном не вычищается по короткому', () => {
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00.000Z')
    vi.setSystemTime(start)

    const long = unique('long-window')

    // Короткое окно зовёт первым — именно оно в старой `inMemory.ts` задавало
    // период уборщика и порог протухания для ВСЕХ корзин.
    expect(rateLimit(unique('short-window'), 5, 60_000).ok).toBe(true)

    expect(rateLimit(long, 2, 10 * 60_000).ok).toBe(true)
    expect(rateLimit(long, 2, 10 * 60_000).ok).toBe(true)

    // Через 2 минуты старая реализация уже вычистила бы корзину (2 × 60 с) и лимит
    // сбросился бы досрочно. Окно в 10 минут ещё живо — запрос должен быть отклонён.
    vi.setSystemTime(new Date(start.getTime() + 2 * 60_000))
    expect(rateLimit(long, 2, 10 * 60_000).ok).toBe(false)

    // И после истечения своего окна — снова пропускает.
    vi.setSystemTime(new Date(start.getTime() + 11 * 60_000))
    expect(rateLimit(long, 2, 10 * 60_000).ok).toBe(true)
  })
})

describe('rateLimit и checkRateLimit — одна и та же корзина', () => {
  it('ключи сегодня не пересекаются, поэтому поведение мест не меняется', () => {
    // Ключи UGC/заявок: `ugc-*`, `bookings*`; ключи медиа/чата: `media-file:*`, `chat:*`.
    // Пересечения нет — общий счётчик ничего не меняет для существующих вызовов.
    const key = unique('shared')
    expect(rateLimit(key, 1, 60_000).ok).toBe(true)
    expect(checkRateLimit(key, 1, 60_000).allowed).toBe(false)
  })
})
