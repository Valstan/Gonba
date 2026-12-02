import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as envCanon from '@/utilities/env'

/**
 * Промт КАРМАНА #553 — «безопасное обслуживание».
 *
 * Закреплён один контур: **числовая конфигурация из окружения**. Канон разбора
 * был заведён ещё в #519 (`utilities/env.ts` → `readPositiveIntEnv`), но применён
 * был **в одном месте из восемнадцати**: остальные семнадцать мест читали числа
 * из env двумя негодными способами, и каждое из них при опечатке в переменной
 * **работало наоборот**:
 *
 *   - форма A `Number(process.env.X || D)` — дефолт **внутри** `Number`, поэтому
 *     мусор превращался в `NaN` и **проходил насквозь** (7 мест);
 *   - форма B `Number(process.env.X) || D` — `NaN` и `0` отсекались, но
 *     **отрицательное, дробное и `Infinity` проходили насквозь** (10 мест).
 *
 * Замеры, на которых стоят проверки (Node, реальный рантайм):
 *   - `setTimeout(fn, NaN)` срабатывает через ~1 мс (`TimeoutNaNWarning`:
 *     «Timeout duration was set to 1») — то есть таймаут `NaN` = мгновенный
 *     обрыв запроса;
 *   - `setInterval(fn, NaN)` — период ~1 мс (3 тика за 59 мс);
 *   - `for (attempt = 0; attempt <= NaN; attempt++)` — **0 итераций**: запрос
 *     не уходит вообще, а наружу уходит ошибка «request failed — Unknown error»;
 *   - `1 >= NaN` и `Date.now() < NaN` — всегда `false`: предохранитель молча
 *     выключен, а уборка корзины не удаляет ничего.
 *
 * Проверка на старом коде: `git stash push -u -- web/src` → этот файл падает
 * (см. приёмку в разборе `docs/mind/runs/2026-12-02-karman-553-safe-maintenance.md`).
 */

/* ─────────────────────────── моки ─────────────────────────── */

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  getPayload: async () => ({
    // Health-check ждёт `count` (проверка живости БД) и `find` (снимок VK-sync).
    // `getPayload` отвечает **медленнее** таймаута в 1 мс: иначе гонка
    // `Promise.race` решилась бы микрозадачей раньше таймера, и старый код с
    // `NaN`-таймаутом выглядел бы здоровым.
    ...(await (async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return {}
    })()),
    count: async () => ({ totalDocs: 1 }),
    find: async () => ({ docs: [] }),
  }),
}))

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
}))

vi.mock('next/navigation', () => ({
  redirect: () => {
    throw new Error('redirect')
  },
}))

/** Подменить env так, чтобы числа читались на актуальных значениях. */
const stubEnv = (env: Record<string, string | undefined>) => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) vi.stubEnv(key, undefined)
    else vi.stubEnv(key, value)
  }
}

/**
 * Импорт модуля, которого на СТАРОМ коде ещё нет.
 *
 * Путь передаётся **переменной**: иначе импорт-анализ vite пытается разрешить
 * его на этапе трансформации, не находит — и уронил бы **весь** набор тестов
 * («no tests» вместо списка падений). А нужен именно отчёт по проверкам: какие
 * красные на старом коде (то есть чинимые дефекты), а какие зелёные
 * (контрольные).
 */
const importMaybeMissing = async (relativePath: string): Promise<Record<string, unknown> | null> => {
  try {
    const mod = await import(/* @vite-ignore */ relativePath)
    return mod as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Перезагрузить модуль с заданным env.
 *
 * Числа конфигурации читаются **на импорте модуля** (там, где это так), поэтому
 * env надо выставить **до** импорта, а сам модуль — перезагрузить
 * (`vi.resetModules`), иначе останется та версия, что загрузилась при первом
 * импорте файла теста.
 */
const loadWithEnv = async <T>(relativePath: string, env: Record<string, string | undefined>): Promise<T> => {
  vi.resetModules()
  stubEnv(env)
  return (await import(/* @vite-ignore */ relativePath)) as T
}

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

/* ─────────── 1. канон: две формы разбора числа из env ─────────── */

describe('канон разбора чисел из env', () => {
  it('readPositiveIntEnv: положительное целое или дефолт', () => {
    const read = envCanon.readPositiveIntEnv
    expect(typeof read).toBe('function')
    if (!read) return

    stubEnv({
      SMOKE_OK: '240',
      SMOKE_ZERO: '0',
      SMOKE_NEG: '-5',
      SMOKE_JUNK: 'abc',
      SMOKE_EMPTY: '',
      SMOKE_HUGE: '1e999',
      SMOKE_FRACTION: '2.5',
    })

    expect(read('SMOKE_OK', 7)).toBe(240)
    expect(read('SMOKE_ABSENT', 7)).toBe(7)
    expect(read('SMOKE_ZERO', 7)).toBe(7)
    expect(read('SMOKE_NEG', 7)).toBe(7)
    expect(read('SMOKE_JUNK', 7)).toBe(7)
    expect(read('SMOKE_EMPTY', 7)).toBe(7)
    expect(read('SMOKE_HUGE', 7)).toBe(7)
    expect(read('SMOKE_FRACTION', 7)).toBe(7)
  })

  it('readNonNegativeIntEnv: ноль — осмысленное значение, мусор — дефолт', () => {
    // На СТАРОМ коде этой функции нет — проверка падает (это и есть красный).
    const read = envCanon.readNonNegativeIntEnv as
      | ((name: string, fallback: number) => number)
      | undefined
    expect(typeof read).toBe('function')
    if (!read) return

    stubEnv({
      SMOKE_NN_OK: '240',
      SMOKE_NN_ZERO: '0',
      SMOKE_NN_NEG: '-5',
      SMOKE_NN_JUNK: 'abc',
      SMOKE_NN_EMPTY: '',
      SMOKE_NN_HUGE: '1e999',
      SMOKE_NN_FRACTION: '2.5',
    })

    expect(read('SMOKE_NN_OK', 7)).toBe(240)
    expect(read('SMOKE_NN_ABSENT', 7)).toBe(7)
    // Ключевое отличие от «положительного» правила: 0 здесь НЕ мусор.
    expect(read('SMOKE_NN_ZERO', 7)).toBe(0)
    expect(read('SMOKE_NN_NEG', 7)).toBe(7)
    expect(read('SMOKE_NN_JUNK', 7)).toBe(7)
    expect(read('SMOKE_NN_EMPTY', 7)).toBe(7)
    expect(read('SMOKE_NN_HUGE', 7)).toBe(7)
    expect(read('SMOKE_NN_FRACTION', 7)).toBe(7)
  })

  it('плохое значение не проходит молча: про него говорят в лог', () => {
    const read = envCanon.readNonNegativeIntEnv as
      | ((name: string, fallback: number) => number)
      | undefined
    expect(typeof read).toBe('function')
    if (!read) return

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    stubEnv({ SMOKE_NN_NOISY: 'nonsense' })

    expect(read('SMOKE_NN_NOISY', 5)).toBe(5)
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]?.[0])).toContain('SMOKE_NN_NOISY')
    warn.mockRestore()
  })
})

/* ─────────── 2. конфигурация UGC: правило не инвертируется ─────────── */

describe('конфигурация UGC: правило не инвертируется', () => {
  type Ugc = {
    UGC_MAX_PHOTO_MB: number
    UGC_MAX_VIDEO_MB: number
    UGC_MAX_FILES: number
    UGC_REPORT_HIDE_THRESHOLD: number
  }

  const loadUgc = (env: Record<string, string | undefined>) =>
    loadWithEnv<Ugc>('../../src/server/ugc/ugc', env)

  it('отрицательный лимит размера НЕ превращает загрузку в стену 413', async () => {
    // На старом коде UGC_MAX_PHOTO_MB = -1 → maxBytes отрицательный → любой
    // файл отклоняется (413), то есть загрузка в ленту мертва.
    const ugc = await loadUgc({ UGC_MAX_PHOTO_MB: '-1' })
    expect(ugc.UGC_MAX_PHOTO_MB).toBe(12)
  })

  it('отрицательный лимит файлов НЕ отклоняет каждую публикацию', async () => {
    // На старом коде UGC_MAX_FILES = -1 → `extra.length > -2` всегда true →
    // любая публикация с файлами отклоняется (400).
    const ugc = await loadUgc({ UGC_MAX_FILES: '-1' })
    expect(ugc.UGC_MAX_FILES).toBe(20)
  })

  it('отрицательный порог модерации НЕ скрывает контент по первой жалобе', async () => {
    // На старом коде UGC_REPORT_HIDE_THRESHOLD = -1 → `totalDocs >= -1` всегда
    // true → порог 3 тихо превращался в 1.
    const ugc = await loadUgc({ UGC_REPORT_HIDE_THRESHOLD: '-1' })
    expect(ugc.UGC_REPORT_HIDE_THRESHOLD).toBe(3)
  })

  it('мусор в env не превращается в NaN', async () => {
    const ugc = await loadUgc({
      UGC_MAX_PHOTO_MB: 'abc',
      UGC_MAX_VIDEO_MB: 'abc',
      UGC_MAX_FILES: 'abc',
      UGC_REPORT_HIDE_THRESHOLD: 'abc',
    })
    expect(ugc.UGC_MAX_PHOTO_MB).toBe(12)
    expect(ugc.UGC_MAX_VIDEO_MB).toBe(100)
    expect(ugc.UGC_MAX_FILES).toBe(20)
    expect(ugc.UGC_REPORT_HIDE_THRESHOLD).toBe(3)
  })

  it('корректные значения работают как прежде', async () => {
    const ugc = await loadUgc({
      UGC_MAX_PHOTO_MB: '25',
      UGC_MAX_VIDEO_MB: '200',
      UGC_MAX_FILES: '5',
      UGC_REPORT_HIDE_THRESHOLD: '7',
    })
    expect(ugc.UGC_MAX_PHOTO_MB).toBe(25)
    expect(ugc.UGC_MAX_VIDEO_MB).toBe(200)
    expect(ugc.UGC_MAX_FILES).toBe(5)
    expect(ugc.UGC_REPORT_HIDE_THRESHOLD).toBe(7)
  })

  it('дефолты — как прежде', async () => {
    const ugc = await loadUgc({
      UGC_MAX_PHOTO_MB: undefined,
      UGC_MAX_VIDEO_MB: undefined,
      UGC_MAX_FILES: undefined,
      UGC_REPORT_HIDE_THRESHOLD: undefined,
    })
    expect(ugc.UGC_MAX_PHOTO_MB).toBe(12)
    expect(ugc.UGC_MAX_VIDEO_MB).toBe(100)
    expect(ugc.UGC_MAX_FILES).toBe(20)
    expect(ugc.UGC_REPORT_HIDE_THRESHOLD).toBe(3)
  })
})

/* ─────────── 3. health-check: мусор в env не роняет живой прод ─────────── */

describe('health-check: таймаут из env проходит проверку', () => {
  type HealthRoute = { GET: () => Promise<Response> }

  const loadHealth = (env: Record<string, string | undefined>) =>
    loadWithEnv<HealthRoute>('../../src/app/api/health/route', env)

  it('мусор в HEALTHCHECK_TIMEOUT_MS НЕ превращает health в 503', async () => {
    // На старом коде таймаут = NaN → setTimeout(fn, NaN) срабатывает через 1 мс →
    // гонка выигрывает таймер → health отдаёт 503 при живом проде.
    const { GET } = await loadHealth({ HEALTHCHECK_TIMEOUT_MS: 'abc' })
    const res = await GET()
    expect(res.status).toBe(200)
  })

  it('нулевой таймаут НЕ превращает health в 503', async () => {
    // На старом коде `Number('0' || 3000)` = 0 (строка '0' истинна) → тот же
    // мгновенный обрыв.
    const { GET } = await loadHealth({ HEALTHCHECK_TIMEOUT_MS: '0' })
    const res = await GET()
    expect(res.status).toBe(200)
  })

  it('корректный таймаут работает как прежде', async () => {
    const { GET } = await loadHealth({ HEALTHCHECK_TIMEOUT_MS: '3000' })
    const res = await GET()
    expect(res.status).toBe(200)
  })
})

/* ─────────── 4. Яндекс.Диск: число повторов ─────────── */

describe('клиент Яндекс.Диска: число повторов из env', () => {
  type DiskModule = {
    listYandexDisk: (path?: string) => Promise<unknown>
    YandexDiskError: new (message: string, status: number, body?: string) => Error
  }

  const loadDisk = (env: Record<string, string | undefined>) =>
    loadWithEnv<DiskModule>('../../src/server/integrations/yandex-disk', env)

  it('мусор в числе повторов НЕ отменяет запрос вообще', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchSpy)

    const disk = await loadDisk({
      YANDEX_DISK_TOKEN: 'token',
      YANDEX_DISK_RETRIES: 'abc',
      YANDEX_DISK_BACKOFF_MS: '0',
    })

    // На старом коде `attempt <= NaN` — цикл не выполняется ни разу: запрос не
    // уходит вообще, а ошибка врёт «request failed — Unknown error».
    await expect(disk.listYandexDisk('/')).rejects.toThrow(/network down/)
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0)
  })

  it('ноль повторов — осмысленное значение: он сохранён', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchSpy)

    const disk = await loadDisk({
      YANDEX_DISK_TOKEN: 'token',
      YANDEX_DISK_RETRIES: '0',
      YANDEX_DISK_BACKOFF_MS: '0',
    })

    await expect(disk.listYandexDisk('/')).rejects.toThrow(/network down/)
    // Ровно одна попытка — «без повторов», как и было.
    expect(fetchSpy.mock.calls.length).toBe(1)
  })

  it('корректное число повторов работает как прежде', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchSpy)

    const disk = await loadDisk({
      YANDEX_DISK_TOKEN: 'token',
      YANDEX_DISK_RETRIES: '2',
      YANDEX_DISK_BACKOFF_MS: '0',
    })

    await expect(disk.listYandexDisk('/')).rejects.toThrow(/network down/)
    // 1 попытка + 2 повтора.
    expect(fetchSpy.mock.calls.length).toBe(3)
  })
})

/* ─────────── 5. счётчик Метрики: одно правило вместо трёх копий ─────────── */

describe('счётчик Метрики: одно правило', () => {
  it('правило живёт в одном месте и ведёт себя по контракту', async () => {
    const analytics = await importMaybeMissing('../../src/utilities/analytics')
    const readYmCounterId = analytics?.readYmCounterId as (() => number) | undefined
    expect(typeof readYmCounterId).toBe('function')
    if (!readYmCounterId) return

    // Переменной нет — счётчик выключен (это и есть дефолт).
    stubEnv({ YM_COUNTER_ID: undefined })
    expect(readYmCounterId()).toBe(0)

    stubEnv({ YM_COUNTER_ID: '111457955' })
    expect(readYmCounterId()).toBe(111457955)

    // Ноль — осмысленное значение («счётчик выключен»), его не отбрасываем.
    stubEnv({ YM_COUNTER_ID: '0' })
    expect(readYmCounterId()).toBe(0)

    // На старом коде `Number('-1') || 0` = -1 → битый адрес Метрики.
    stubEnv({ YM_COUNTER_ID: '-1' })
    expect(readYmCounterId()).toBe(0)

    stubEnv({ YM_COUNTER_ID: 'abc' })
    expect(readYmCounterId()).toBe(0)
  })

  it('runtime-конфиг отдаёт проверенный номер счётчика', async () => {
    stubEnv({ YM_COUNTER_ID: '-1' })
    const { GET } = await import('@/app/api/analytics-config/route')
    const res = await GET()
    const body = (await res.json()) as { ymCounterId: number }
    // На старом коде здесь было -1.
    expect(body.ymCounterId).toBe(0)
  })
})

/* ─────────── 6. VK-шлюз: таймаут из env ─────────── */

describe('VK-шлюз: таймаут из env', () => {
  type Gateway = { gatewayCall: <T = unknown>(method: string, params: object) => Promise<T> }

  const loadGateway = (env: Record<string, string | undefined>) =>
    loadWithEnv<Gateway>('../../src/server/integrations/vk-gateway', env)

  it('отрицательный таймаут НЕ обрывает каждый запрос шлюза', async () => {
    // Мок fetch уважает signal — как настоящий.
    const fetchSpy = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () =>
              resolve({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ ok: true, response: { items: [] } }),
              }),
            60,
          )
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        }),
    )
    vi.stubGlobal('fetch', fetchSpy)

    const gateway = await loadGateway({
      SARAFAN_GATEWAY_KEY: 'test-key',
      SARAFAN_GATEWAY_TIMEOUT_MS: '-1',
    })

    // На старом коде AbortSignal.timeout(-1) срабатывает через ~1 мс → запрос
    // обрывается, и шлюз «недоступен» при живом шлюзе.
    await expect(gateway.gatewayCall('wall.get', {})).resolves.toEqual({ items: [] })
  })

  it('корректный таймаут работает как прежде', async () => {
    const fetchSpy = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () =>
              resolve({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ ok: true, response: { items: [] } }),
              }),
            60,
          )
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        }),
    )
    vi.stubGlobal('fetch', fetchSpy)

    const gateway = await loadGateway({
      SARAFAN_GATEWAY_KEY: 'test-key',
      SARAFAN_GATEWAY_TIMEOUT_MS: '12000',
    })

    await expect(gateway.gatewayCall('wall.get', {})).resolves.toEqual({ items: [] })
  })
})

/* ─────────── 7. порт бокса: адрес не становится невалидным ─────────── */

describe('порт бокса: адрес /api/users/me', () => {
  it('отрицательный PORT НЕ превращает адрес в невалидный', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(String(url))
        throw new Error('network down')
      }),
    )

    stubEnv({ PORT: '-1' })
    const { getMeUser } = await import('@/utilities/getMeUser')

    await expect(getMeUser()).rejects.toThrow()

    // На старом коде адрес был `http://127.0.0.1:-1` — невалидный, и страница
    // отдавала 500 вместо редиректа гостя.
    expect(urls.some((u) => u.includes('127.0.0.1:-1'))).toBe(false)
    expect(urls.some((u) => u.includes('127.0.0.1:3000'))).toBe(true)
  })

  it('корректный PORT работает как прежде', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(String(url))
        throw new Error('network down')
      }),
    )

    stubEnv({ PORT: '8080' })
    const { getMeUser } = await import('@/utilities/getMeUser')

    await expect(getMeUser()).rejects.toThrow()
    expect(urls.some((u) => u.includes('127.0.0.1:8080'))).toBe(true)
  })
})
