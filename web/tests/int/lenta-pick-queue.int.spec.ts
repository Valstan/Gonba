import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  admitPick,
  queueRoom,
  releasePicks,
  removePick,
  type PickQueue,
  type PickUrlApi,
} from '@/components/Lenta/pickQueue'
import type { Prepared } from '@/components/Lenta/ugcClient'

/**
 * Промт КАРМАНА #1028 — «безопасное обслуживание». Очередь файлов «Народной
 * ленты»: **отклонённый файл не оставляет blob-URL**, а правило «сколько
 * влезает» живёт в одном месте и считается по текущей очереди.
 *
 * **Что было сломано.**
 *
 *   1. **Утечка blob-URL.** `URL.createObjectURL(p.blob)` вызывался ДО
 *      проверки «влезает ли файл», а проверка жила внутри апдейтера
 *      состояния (`setFiles((prev) => prev.length >= CLIENT_MAX_FILES ? …)`).
 *      Отклонённый файл **выбрасывался**, а его object-URL **оставался жить**
 *      до закрытия вкладки.
 *   2. **Молчаливый выброс.** `errCode('too_many')` ставился по **снимку**
 *      `files.length` из замыкания рендера, а не по фактической очереди.
 *      Два параллельных `addFiles()` (камера + галерея) считали «место» по
 *      одному снимку — файл исчезал без единого сообщения.
 *   3. **Object-URL не отзывались при уходе со страницы** — кейс «размонтировали
 *      с открытой формой» не был покрыт вообще.
 *
 * **Как проверяем.** jsdom не реализует `URL.createObjectURL`, поэтому API
 * внедряется: тест видит **каждый** вызов создания и отзыва URL. Это и есть
 * приёмка дефекта — «отклонённый файл не создаёт URL» проверяется напрямую,
 * а не «похоже, что не создаёт».
 */

const prepared = (n: number): Prepared => ({
  kind: 'photo',
  blob: { size: n } as unknown as Blob,
  mime: 'image/jpeg',
  bytes: n,
  width: 100,
  height: 100,
  durationSec: null,
})

/** Подменный API object-URL: видно каждый create и каждый revoke. */
const makeUrls = () => {
  const created: string[] = []
  const revoked: string[] = []
  let counter = 0
  const urls: PickUrlApi = {
    createObjectURL: () => {
      counter += 1
      const url = `blob:fake/${counter}`
      created.push(url)
      return url
    },
    revokeObjectURL: (url) => {
      revoked.push(url)
    },
  }
  return { urls, created, revoked }
}

describe('#1028 — очередь файлов: вместимость считается по текущей очереди', () => {
  it('сколько влезает: место считается по текущей длине очереди', () => {
    expect(queueRoom([], 20)).toBe(20)
    expect(queueRoom([{ id: 'p1' } as never], 20)).toBe(19)
  })

  it('сколько влезает: переполненная очередь даёт ноль, а не отрицательное число', () => {
    const overfull = Array.from({ length: 3 }, (_, i) => ({ id: `p${i}` })) as PickQueue
    expect(queueRoom(overfull, 2)).toBe(0)
  })

  it('файл влезает — в очередь добавлен, URL создан один раз', () => {
    const { urls, created } = makeUrls()

    const result = admitPick([], prepared(10), 'p1', 20, urls)

    expect(result.accepted).toBe(true)
    expect(result.queue).toHaveLength(1)
    expect(result.queue[0]?.id).toBe('p1')
    expect(result.queue[0]?.previewUrl).toBe(created[0])
    expect(created).toHaveLength(1)
  })

  it('очередь не мутируется на месте — возвращается новый список', () => {
    const { urls } = makeUrls()
    const queue: PickQueue = []

    const result = admitPick(queue, prepared(10), 'p1', 20, urls)

    expect(queue).toHaveLength(0)
    expect(result.queue).not.toBe(queue)
  })

  it('очередь полна — файл отклонён, и URL для него НЕ создаётся (то, что текло)', () => {
    const { urls, created } = makeUrls()
    const full = Array.from({ length: 2 }, (_, i) => ({
      id: `p${i}`,
      prepared: prepared(1),
      previewUrl: `blob:fake/existing-${i}`,
    })) as PickQueue

    const result = admitPick(full, prepared(10), 'p3', 2, urls)

    expect(result.accepted).toBe(false)
    expect(result.previewUrl).toBeNull()
    expect(result.queue).toHaveLength(2)
    // Ключевое: отклонённый файл не создаёт object-URL — отзывать нечего.
    expect(created).toHaveLength(0)
  })

  it('сценарий переполнения: создано URL ровно по числу принятых файлов', () => {
    const { urls, created, revoked } = makeUrls()
    let queue: PickQueue = []

    for (let i = 1; i <= 5; i += 1) {
      const result = admitPick(queue, prepared(i), `p${i}`, 2, urls)
      if (result.accepted) queue = result.queue
    }

    expect(queue).toHaveLength(2)
    expect(created).toHaveLength(2)
    // Ничего не отозвано: принятые файлы ещё в очереди и показываются.
    expect(revoked).toHaveLength(0)
  })

  it('файл убран из очереди — его URL отозван ровно один раз', () => {
    const { urls, created, revoked } = makeUrls()
    const admitted = admitPick([], prepared(10), 'p1', 20, urls)

    const { queue, removed } = removePick(admitted.queue, 'p1')
    if (removed) releasePicks([removed], urls)

    expect(removed?.id).toBe('p1')
    expect(queue).toHaveLength(0)
    expect(revoked).toEqual([created[0]])
  })

  it('убран несуществующий файл — очередь не меняется, URL не отзывается', () => {
    const { urls, revoked } = makeUrls()
    const admitted = admitPick([], prepared(10), 'p1', 20, urls)

    const { queue, removed } = removePick(admitted.queue, 'нет-такого')

    expect(removed).toBeNull()
    expect(queue).toBe(admitted.queue)
    expect(revoked).toHaveLength(0)
  })

  it('очередь очищена целиком — URL всех файлов отозваны', () => {
    const { urls, created, revoked } = makeUrls()
    let queue: PickQueue = []
    for (const id of ['p1', 'p2', 'p3']) {
      queue = admitPick(queue, prepared(1), id, 20, urls).queue
    }

    releasePicks(queue, urls)

    expect(created).toHaveLength(3)
    expect(revoked).toEqual(created)
  })
})

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')
const SRC = path.join(WEB_ROOT, 'src')

const read = (...parts: string[]): string => readFileSync(path.join(SRC, ...parts), 'utf8')

/**
 * Убирает комментарии, чтобы гвард смотрел на **код**, а не на текст: в
 * докстрингах объясняется, какие правила были до правки, — и это выглядело бы
 * как нарушение.
 */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

const UPLOAD = ['components', 'Lenta', 'LentaUpload.tsx']
const CAMERA = ['components', 'Lenta', 'LentaCamera.tsx']

describe('#1028 — правило очереди живёт в одном месте (компонент — тонкая надстройка)', () => {
  it('компонент не создаёт object-URL сам — URL создаёт правило очереди', () => {
    const text = stripComments(read(...UPLOAD))

    expect(
      text.includes('URL.createObjectURL'),
      'Компонент снова создаёт preview-URL сам — значит проверка вместимости может ' +
        'снова оказаться ПОСЛЕ создания URL, и отклонённый файл останется течь.',
    ).toBe(false)
  })

  it('компонент не отзывает object-URL по месту — отзыв живёт в правиле очереди', () => {
    const text = stripComments(read(...UPLOAD))

    expect(text.includes('URL.revokeObjectURL')).toBe(false)
    expect(text).toContain('releasePicks')
  })

  it('в компоненте нет прежней проверки «влезает» внутри апдейтера состояния', () => {
    const text = stripComments(read(...UPLOAD))

    expect(
      /prev\.length\s*>=\s*CLIENT_MAX_FILES/.test(text),
      'Проверка вместимости снова оказалась ВНУТРИ апдейтера состояния: React вызывает ' +
        'апдейтер при рендере, и отклонённый файл уходит молча.',
    ).toBe(false)
  })

  it('в компоненте нет расчёта места по снимку рендера', () => {
    const text = stripComments(read(...UPLOAD))

    expect(
      /CLIENT_MAX_FILES\s*-\s*files\.length/.test(text),
      '«Место» снова считается по снимку `files.length` из замыкания рендера — два ' +
        'параллельных добавления считают его одинаково, и файл уходит молча.',
    ).toBe(false)
  })

  it('компонент берёт правило из общего модуля очереди', () => {
    const text = stripComments(read(...UPLOAD))

    expect(text).toContain('admitPick')
    expect(text).toContain('queueRoom')
    expect(text).toContain("from './pickQueue'")
  })

  it('уход со страницы отзывает URL очереди (размонтирование покрыто)', () => {
    const text = stripComments(read(...UPLOAD))

    expect(
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?return\s*\(\)\s*=>\s*\{[\s\S]*?releasePicks/.test(text),
      'Размонтирование с открытой формой снова не отзывает preview-URL — object-URL ' +
        'доживает до закрытия вкладки.',
    ).toBe(true)
  })

  it('камера не отдаёт файл в очередь, если форма уже закрыта', () => {
    const text = stripComments(read(...CAMERA))

    expect(
      text.includes('aliveRef'),
      'В камере снова нет проверки «компонент ещё жив» — файл, дождавшийся конца ' +
        'записи после закрытия формы, попадает в очередь поста «призраком».',
    ).toBe(true)
    // Проверка стоит в обоих асинхронных местах: снимок (toBlob) и запись (onstop).
    expect(text.match(/if \(!aliveRef\.current\) return/g)?.length ?? 0).toBe(2)
  })
})
