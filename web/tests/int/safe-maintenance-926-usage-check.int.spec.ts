import { describe, expect, it } from 'vitest'

/**
 * Промт КАРМАНА #926 — «безопасное обслуживание». Проверка «где используется
 * файл» на Яндекс.Диске: **состояния правды** и **обход выборки без
 * молчаливого обрезания**.
 *
 * **Что было сломано.**
 *
 *   1. **Сбой хранилища выглядел как «файл не используется».** В маршруте
 *      `/yadisk-api/usage` стояли два `catch {}`: обрыв БД, таймаут пула или
 *      незакрытая миграция отдавались как `200 { usages: [] }`. Для админа это
 *      неотличимо от честного «использований нет» — и он удалял файл, который
 *      на сайте нужен. Ровно тот класс, что закрыт в #398 («404 ≠ сбой БД»).
 *   2. **Выборка обрезалась молча.** `limit: 200` (медиа) и `limit: 50`
 *      (документы) без пагинации: файл, который используется, мог просто не
 *      попасть в ответ — и ответ «использований нет» был ложью.
 *   3. **В клиенте три разных вещи выглядели как «Не используется»**: проверка
 *      прошла и ничего не нашлось; проверка **упала** (ошибка глоталась, и
 *      пустой список выдавался за «не используется»); файл **не проверялся
 *      вовсе** (`.slice(0, 60)` молча отбрасывал хвост списка файлов).
 *
 * Правило состояний живёт в `utilities/usageCheck.ts` — его читают и сервер,
 * и клиент. Гварды на исходники — в
 * `safe-maintenance-926-usage-check-guards.int.spec.ts`.
 */

import { collectAllPages } from '@/server/media-usage/usageLookup'
import {
  mergeUsageStates,
  selectPathsToCheck,
  usageCellState,
  USAGE_AUTO_CHECK_LIMIT,
  type UsageCheckState,
} from '@/utilities/usageCheck'

const usage = (id: number) => ({
  collection: 'posts',
  id,
  title: `Пост ${id}`,
  adminUrl: `https://example.site/admin/collections/posts/${id}`,
})

describe('#926 — «Не используется» значит ровно одно: проверка прошла и ничего не нашлось', () => {
  it('проверенный файл без использований — «Не используется»', () => {
    expect(usageCellState({ status: 'checked', usages: [] })).toEqual({
      kind: 'label',
      text: 'Не используется',
    })
  })

  it('проверенный файл с использованиями отдаёт их списком', () => {
    const cell = usageCellState({ status: 'checked', usages: [usage(1)] })
    expect(cell.kind).toBe('usages')
    if (cell.kind === 'usages') {
      expect(cell.usages).toHaveLength(1)
    }
  })

  it('упавшая проверка — это «ошибка проверки», а НЕ «Не используется»', () => {
    const cell = usageCellState({ status: 'failed', message: 'БД недоступна' })
    expect(cell).toEqual({ kind: 'label', text: 'ошибка проверки' })
    expect(cell.kind === 'label' && cell.text).not.toBe('Не используется')
  })

  it('непроверенный файл — «не проверено», а НЕ «Не используется»', () => {
    const cell = usageCellState({ status: 'unchecked' })
    expect(cell).toEqual({ kind: 'label', text: 'не проверено' })
    expect(cell.kind === 'label' && cell.text).not.toBe('Не используется')
  })

  it('файл без записи о проверке — тоже «не проверено» (не «Не используется»)', () => {
    expect(usageCellState(undefined)).toEqual({ kind: 'label', text: 'не проверено' })
  })

  it('идущая проверка — «...», а не «Не используется»', () => {
    expect(usageCellState({ status: 'checking' })).toEqual({ kind: 'label', text: '...' })
  })
})

describe('#926 — какие пути ещё проверять', () => {
  const states: Record<string, UsageCheckState> = {
    '/a.jpg': { status: 'checked', usages: [] },
    '/b.jpg': { status: 'checking' },
    '/c.jpg': { status: 'unchecked' },
    '/d.jpg': { status: 'failed', message: 'таймаут' },
  }

  it('проверенные и проверяемые повторно не трогаем', () => {
    expect(selectPathsToCheck(['/a.jpg', '/b.jpg'], states)).toEqual([])
  })

  it('непроверенные и упавшие — берём (упавшую стоит повторить)', () => {
    expect(selectPathsToCheck(['/c.jpg', '/d.jpg'], states)).toEqual(['/c.jpg', '/d.jpg'])
  })

  it('путь без записи о проверке — непроверенный', () => {
    expect(selectPathsToCheck(['/new.jpg'], states)).toEqual(['/new.jpg'])
  })
})

describe('#926 — состояния сливаются в одну карту', () => {
  it('новое состояние заменяет старое, старая карта не мутируется', () => {
    const previous: Record<string, UsageCheckState> = { '/a.jpg': { status: 'checking' } }
    const next = mergeUsageStates(previous, [
      { path: '/a.jpg', state: { status: 'checked', usages: [] } },
      { path: '/b.jpg', state: { status: 'failed', message: 'БД недоступна' } },
    ])

    expect(next['/a.jpg']).toEqual({ status: 'checked', usages: [] })
    expect(next['/b.jpg']).toEqual({ status: 'failed', message: 'БД недоступна' })
    expect(previous['/a.jpg']).toEqual({ status: 'checking' })
    expect(Object.keys(previous)).toEqual(['/a.jpg'])
  })

  it('пустой список изменений — карта та же самая', () => {
    const previous: Record<string, UsageCheckState> = { '/a.jpg': { status: 'checked', usages: [] } }
    expect(mergeUsageStates(previous, [])).toBe(previous)
  })
})

describe('#926 — обход выборки по страницам: хвост не теряется', () => {
  it('одна страница — все документы', async () => {
    const docs = await collectAllPages(async () => ({ docs: [{ id: 1 }, { id: 2 }], totalPages: 1 }))
    expect(docs).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('несколько страниц — все документы, а не только первая', async () => {
    const pages: Record<number, { docs: Array<{ id: number }>; totalPages: number }> = {
      1: { docs: [{ id: 1 }, { id: 2 }], totalPages: 3 },
      2: { docs: [{ id: 3 }, { id: 4 }], totalPages: 3 },
      3: { docs: [{ id: 5 }], totalPages: 3 },
    }
    const asked: number[] = []

    const docs = await collectAllPages(async (page) => {
      asked.push(page)
      return pages[page]
    })

    expect(docs.map((doc) => doc.id)).toEqual([1, 2, 3, 4, 5])
    expect(asked).toEqual([1, 2, 3])
  })

  it('пустая страница завершает обход (страховка от бесконечного цикла)', async () => {
    const asked: number[] = []
    const docs = await collectAllPages(async (page) => {
      asked.push(page)
      return { docs: [], totalPages: 99 }
    })

    expect(docs).toEqual([])
    expect(asked).toEqual([1])
  })

  it('ошибка выборки ПРОБРАСЫВАЕТСЯ — её нельзя превратить в «пусто»', async () => {
    await expect(
      collectAllPages(async () => {
        throw new Error('БД недоступна')
      }),
    ).rejects.toThrow('БД недоступна')
  })

  it('ошибка на ВТОРОЙ странице тоже пробрасывается (хвост не «теряется тихо»)', async () => {
    await expect(
      collectAllPages(async (page) => {
        if (page === 1) return { docs: [{ id: 1 }], totalPages: 2 }
        throw new Error('таймаут пула')
      }),
    ).rejects.toThrow('таймаут пула')
  })
})

describe('#926 — фоновая волна ограничена, и это видно', () => {
  it('предел фоновой проверки — конечное положительное число', () => {
    expect(Number.isFinite(USAGE_AUTO_CHECK_LIMIT)).toBe(true)
    expect(USAGE_AUTO_CHECK_LIMIT).toBeGreaterThan(0)
  })
})
