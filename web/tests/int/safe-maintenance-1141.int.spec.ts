import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { yandexDiskErrorResponse, YandexDiskError } from '@/server/integrations/yandex-disk'
import { readPositiveInt } from '@/utilities/numbers'
import { saveViaApi } from '@/utilities/saveViaApi'

/**
 * Промт КАРМАНА #1141 — «безопасное обслуживание». Контуры правок и медиатеки:
 * **доступ, разбор ввода, сохранение и отказ хранилища — по одному правилу.**
 *
 * **Что было сломано (пять находок, у каждой — причина).**
 *
 *   1. **Разрушающие media-маршруты принимали не-числа как id.**
 *      `Number(body.id)` приводит к числу **любой** тип: `Number(true) === 1`,
 *      `Number([5]) === 5`. Проверка `Number.isInteger` это не отсекала, потому
 *      что к моменту проверки значение уже было числом. Итог: тело
 *      `{"id": true}` удаляло медиафайл **#1**, а `{"id": [5]}` — **#5**.
 *      Оператор видел «удалено», а файл был не тот.
 *   2. **Гейт роли был написан руками в трёх маршрутах** контура медиатеки
 *      (`/api/media/usage`, `/api/media/force-delete`, `/api/media/replace`),
 *      плюс рядом лежал `requireAdmin` — та же проверка с набором ролей,
 *      зашитым внутрь. Четыре места, где «кто зовёт» может разойтись.
 *   3. **Правило «сохранить через API» было написано семь раз** — по копии на
 *      каждый inline-редактор, побайтово одинаково (тот же `fetch`, та же
 *      строка `Не удалось сохранить (код): текст`).
 *   4. **Разбор отказа Яндекс.Диска в JSON-ответ был написан три раза** —
 *      одинаково, до символа.
 *   5. **Камера «Народной ленты» держала побочный эффект внутри апдейтера
 *      состояния.** `stopRec()` (снимает таймер и останавливает запись) стоял
 *      внутри `setSeconds((s) => …)`. Апдейдер React обязан быть чистым: его
 *      вызывают дважды (StrictMode) и могут вызвать при отменённом рендере —
 *      то есть запись могла остановиться сама, в непредсказуемый момент.
 *
 * Тест проверяет **свойства** («не-число не id», «гейт один», «правило одно»),
 * а не «файл существует».
 */

// Модуль `payload` нужен маршрутам только ради `createPayloadRequest` — сам он
// тянет конфиг и БД. Подменяем его: тест проверяет разбор входа и гейт, а не БД.
const mocks = vi.hoisted(() => ({
  deleteDoc: vi.fn(async () => ({ id: 1 })),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  user: { id: 1, roles: ['admin', 'editor'] } as { id: number; roles: string[] } | null,
}))

vi.mock('@payload-config', () => ({ default: {} }))

vi.mock('payload', () => ({
  createPayloadRequest: vi.fn(async () => ({
    user: mocks.user,
    payload: { delete: mocks.deleteDoc, logger: mocks.logger },
  })),
}))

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

const sourceOf = (path: string) => readFileSync(join(SRC, path), 'utf8')

// Путь приводим к виду «a/b/c» — тест идёт и на Windows-машине, и на CI (ubuntu).
const relative = (file: string) => relativePath(SRC, file).split(/[\\/]/).join('/')

const SRC_FILES = walk(SRC)

/** Минимальный «запрос»: маршрутам нужны только `json()` и `url`. */
const fakeRequest = (body: unknown, url = 'http://localhost/api/test') =>
  ({
    json: async () => body,
    url,
  }) as unknown as Request

afterEach(() => {
  vi.unstubAllGlobals()
  mocks.deleteDoc.mockClear()
  mocks.logger.error.mockClear()
  mocks.user = { id: 1, roles: ['admin', 'editor'] }
})

// ---------------------------------------------------------------------------
// Ф1. id разбирается честно: не-число — это не id
// ---------------------------------------------------------------------------

describe('Ф1: разрушающие media-маршруты не принимают не-числа как id', () => {
  it('число и числовая строка — принимаются (контракт прежний)', () => {
    expect(readPositiveInt(12)).toBe(12)
    expect(readPositiveInt('12')).toBe(12)
    expect(readPositiveInt(' 12 ')).toBe(12)
    expect(readPositiveInt('12.0')).toBe(12)
  })

  it('булево и массив — НЕ id (именно этот случай ломал удаление)', () => {
    // Раньше `Number(true) === 1` и `Number([5]) === 5`, поэтому `{"id": true}`
    // удалял медиафайл #1, а `{"id": [5]}` — #5.
    expect(Number(true)).toBe(1)
    expect(Number([5])).toBe(5)

    expect(readPositiveInt(true)).toBeNull()
    expect(readPositiveInt(false)).toBeNull()
    expect(readPositiveInt([5])).toBeNull()
    expect(readPositiveInt(['5'])).toBeNull()
    expect(readPositiveInt({})).toBeNull()
    expect(readPositiveInt(null)).toBeNull()
    expect(readPositiveInt(undefined)).toBeNull()
    expect(readPositiveInt('')).toBeNull()
    expect(readPositiveInt('abc')).toBeNull()
  })

  it('не-положительные и дробные — не id', () => {
    expect(readPositiveInt(0)).toBeNull()
    expect(readPositiveInt(-1)).toBeNull()
    expect(readPositiveInt(1.5)).toBeNull()
    expect(readPositiveInt(Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('POST /api/media/force-delete с {"id": true} — отказ 400, файл НЕ удалён', async () => {
    const { POST } = await import('@/app/api/media/force-delete/route')
    const res = await POST(fakeRequest({ id: true }, 'http://localhost/api/media/force-delete'))

    expect(res.status).toBe(400)
    expect(mocks.deleteDoc).not.toHaveBeenCalled()
  })

  it('POST /api/media/force-delete с {"id": [5]} — отказ 400, файл НЕ удалён', async () => {
    const { POST } = await import('@/app/api/media/force-delete/route')
    const res = await POST(fakeRequest({ id: [5] }, 'http://localhost/api/media/force-delete'))

    expect(res.status).toBe(400)
    expect(mocks.deleteDoc).not.toHaveBeenCalled()
  })

  it('POST /api/media/force-delete с обычным id — удаляет ТОТ САМЫЙ файл', async () => {
    const { POST } = await import('@/app/api/media/force-delete/route')
    const res = await POST(fakeRequest({ id: 7 }, 'http://localhost/api/media/force-delete'))

    expect(res.status).toBe(200)
    expect(mocks.deleteDoc).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }))
  })

  it('строковый id «7» — по-прежнему работает (контракт не сузили)', async () => {
    const { POST } = await import('@/app/api/media/force-delete/route')
    const res = await POST(fakeRequest({ id: '7' }, 'http://localhost/api/media/force-delete'))

    expect(res.status).toBe(200)
    expect(mocks.deleteDoc).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }))
  })

  it('маршруты разбирают id общим правилом, а не через Number()', () => {
    for (const path of [
      'app/api/media/force-delete/route.ts',
      'app/api/media/replace/route.ts',
      'app/api/media/usage/route.ts',
    ]) {
      const source = sourceOf(path)
      expect(source).toContain('readPositiveInt(')
      expect(source).not.toMatch(/Number\((body|idParam)\./)
    }
  })
})

// ---------------------------------------------------------------------------
// Ф2. Гейт роли — один механизм, наборы ролей — на месте
// ---------------------------------------------------------------------------

describe('Ф2: гейт роли объявлен в одном месте, наборы ролей не тронуты', () => {
  it('requireAdmin — тонкая обёртка над общим гейтом', () => {
    const source = sourceOf('server/auth/requireAdmin.ts')
    expect(source).toContain('requireRoles(')
    expect(source).not.toContain('createPayloadRequest')
  })

  it('набор ролей инфраструктурного контура прежний (admin|manager)', async () => {
    const { ADMIN_ROLES } = await import('@/server/auth/requireRoles')
    expect([...ADMIN_ROLES]).toEqual(['admin', 'manager'])
  })

  it('контур медиатеки пользуется общим гейтом, а не копией проверки', () => {
    for (const path of [
      'app/api/media/usage/route.ts',
      'app/api/media/force-delete/route.ts',
      'app/api/media/replace/route.ts',
    ]) {
      const source = sourceOf(path)
      expect(source).toContain('requireRoles(')
      // Копия проверки «есть ли роль» — больше не живёт в маршруте.
      expect(source).not.toContain('hasAnyRole(')
      expect(source).not.toContain('createPayloadRequest')
    }
  })

  it('наборы ролей контура медиатеки прежние', () => {
    expect(sourceOf('app/api/media/force-delete/route.ts')).toContain("['admin', 'editor']")
    expect(sourceOf('app/api/media/replace/route.ts')).toContain("['admin', 'editor']")
    expect(sourceOf('app/api/media/usage/route.ts')).toContain("['admin', 'editor', 'manager']")
  })

  it('без роли — 401, с чужой ролью — 403', async () => {
    const { requireRoles } = await import('@/server/auth/requireRoles')

    mocks.user = null
    const anonymous = await requireRoles(fakeRequest({}), ['admin'])
    expect(anonymous.authorized).toBe(false)
    expect(anonymous.authorized === false && anonymous.status).toBe(401)

    mocks.user = { id: 1, roles: ['viewer'] }
    const forbidden = await requireRoles(fakeRequest({}), ['admin'])
    expect(forbidden.authorized).toBe(false)
    expect(forbidden.authorized === false && forbidden.status).toBe(403)

    mocks.user = { id: 1, roles: ['admin'] }
    const allowed = await requireRoles(fakeRequest({}), ['admin'])
    expect(allowed.authorized).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Ф3. Правило сохранения — одно место
// ---------------------------------------------------------------------------

describe('Ф3: правило «сохранить через API» объявлено ровно в одном месте', () => {
  const EDITORS = [
    'app/(frontend)/EditProjectDialog.tsx',
    'components/InlineEdit/PageEditor.client.tsx',
    'components/InlineEdit/PostEditor.client.tsx',
    'components/InlineEdit/ProjectDetailEditor.client.tsx',
    'components/InlineEdit/ProjectGalleryEditor.client.tsx',
    'Footer/FooterEditor.client.tsx',
    'Header/NavEditor.client.tsx',
  ]

  it('все семь редакторов зовут общее правило', () => {
    for (const path of EDITORS) {
      const source = sourceOf(path)
      expect(source).toContain('saveViaApi(')
      // Локальных копий правила сохранения больше нет: ни своей строки ошибки,
      // ни своего PATCH с `credentials` (GET-запросы за данными — это другое).
      expect(source).not.toContain('Не удалось сохранить (')
      // Своего PATCH с `credentials` больше нет (GET-запросы за данными — другое).
      expect(source).not.toMatch(/fetch\([\s\S]{0,240}method: 'PATCH'/)
    }
  })

  it('строка ошибки объявлена ровно в одном файле проекта', () => {
    const holders = SRC_FILES.filter((file) =>
      sourceOf(relative(file)).includes('Не удалось сохранить ('),
    ).map((file) => relative(file))

    expect(holders).toEqual(['utilities/saveViaApi.ts'])
  })

  it('успех — запрос уходит прежним способом', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)

    await saveViaApi({ url: '/api/pages/1', method: 'PATCH', body: { title: 'x' } })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/pages/1')
    expect(init.method).toBe('PATCH')
    expect(init.credentials).toBe('include')
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
    expect(init.body).toBe(JSON.stringify({ title: 'x' }))
  })

  it('отказ — сообщение прежнее (код и текст ответа)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500, text: async () => 'boom' })),
    )

    await expect(saveViaApi({ url: '/api/pages/1', body: {} })).rejects.toThrow(
      'Не удалось сохранить (500): boom',
    )
  })

  it('отказ — текст ответа обрезается до 200 символов', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 400, text: async () => 'x'.repeat(500) })),
    )

    await expect(saveViaApi({ url: '/api/pages/1', body: {} })).rejects.toThrow(
      `Не удалось сохранить (400): ${'x'.repeat(200)}`,
    )
  })

  it('отказ — непрочитанное тело ответа даёт пустой текст, а не сбой', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 503,
        text: async () => {
          throw new Error('stream closed')
        },
      })),
    )

    await expect(saveViaApi({ url: '/api/pages/1', body: {} })).rejects.toThrow(
      'Не удалось сохранить (503): ',
    )
  })
})

// ---------------------------------------------------------------------------
// Ф4. Отказ Яндекс.Диска разбирается в одном месте
// ---------------------------------------------------------------------------

describe('Ф4: разбор отказа Яндекс.Диска в JSON-ответ — один', () => {
  it('ошибка Диска — её статус и её тело', async () => {
    const res = yandexDiskErrorResponse(new YandexDiskError('нет папки', 404, '{"error":"x"}'))

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'нет папки', details: '{"error":"x"}' })
  })

  it('любая другая ошибка — 500 с её сообщением', async () => {
    const res = yandexDiskErrorResponse(new Error('network down'))

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'network down' })
  })

  it('различия контуров выражены параметрами, а не копиями', async () => {
    // home-carousel/disk-images: статус Диска с запасным 502.
    const fallback = yandexDiskErrorResponse(new YandexDiskError('нет папки', 0, 'body'), {
      fallbackStatus: 502,
    })
    expect(fallback.status).toBe(502)

    // yadisk/upload: в тело ответа входит код ошибки Диска.
    const withCode = yandexDiskErrorResponse(new YandexDiskError('нет папки', 404, '{"error":"x"}'), {
      withCode: true,
    })
    expect(withCode.status).toBe(404)
    expect(await withCode.json()).toEqual({
      error: 'нет папки',
      details: '{"error":"x"}',
      code: 'x',
    })

    // home-carousel/disk-images (GET): ошибка НЕ из Диска пробрасывается наружу.
    expect(() =>
      yandexDiskErrorResponse(new Error('network down'), { unknown: 'rethrow' }),
    ).toThrow('network down')
  })

  it('в маршрутах и обработчиках Диска копий разбора не осталось', () => {
    for (const path of [
      'app/yadisk-api/download/route.ts',
      'app/yadisk-api/preview/route.ts',
      'server/endpoints/yadisk/list-actions.ts',
      'server/endpoints/yadisk/upload.ts',
      'app/api/home-carousel/disk-images/route.ts',
    ]) {
      const source = sourceOf(path)
      expect(source).toContain('yandexDiskErrorResponse(')
      expect(source).not.toContain('details: error.body')
    }
  })

  it('правило «details: error.body» объявлено ровно в одном файле проекта', () => {
    const holders = SRC_FILES.filter((file) =>
      sourceOf(relative(file)).includes('details: error.body'),
    ).map((file) => relative(file))

    expect(holders).toEqual(['server/integrations/yandex-disk.ts'])
  })
})

// ---------------------------------------------------------------------------
// Ф5. Камера «Народной ленты»: апдейтер состояния — чистый
// ---------------------------------------------------------------------------

describe('Ф5: камера «Народной ленты» — побочный эффект вне апдейтера состояния', () => {
  it('в апдейтере setSeconds нет побочных эффектов', () => {
    const source = sourceOf('components/Lenta/LentaCamera.tsx')

    // Раньше: `setSeconds((s) => { …; if (n >= MAX) stopRec(); return n })` —
    // `stopRec()` внутри апдейтера, который React вызывает дважды.
    expect(source).not.toMatch(/setSeconds\(\s*\(/)
    expect(source).not.toMatch(/setSeconds\(\s*\(s\)/)
  })

  it('счётчик живёт в ref, а остановка — вне апдейтера', () => {
    const source = sourceOf('components/Lenta/LentaCamera.tsx')

    expect(source).toContain('secondsRef')
    // Остановка записи — в теле таймера, а не в апдейтере состояния.
    expect(source).toMatch(/if \(next >= CLIENT_MAX_VIDEO_SEC\) stopRec\(\)/)
  })
})
