import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

import { describe, expect, it } from 'vitest'

import { mergeMessages, type ChatMessage } from '@/components/Chat/mergeMessages'
import {
  mediaCaptionOf,
  mediaIdOf,
  mediaPreviewUrl,
} from '@/components/InlineEdit/mediaValue'
import {
  startSidebarResize,
  type SidebarResizeEnv,
  type SidebarResizeEvent,
} from '@/components/YandexDiskManager/hooks/sidebarResize'
import {
  buildOrderUpdates,
  orderPatchError,
  summarizeOrderFailures,
} from '@/app/(frontend)/projects/orderPersistence'
import { mediaProxyUrl } from '@/utilities/mediaPath'

/**
 * Промт КАРМАНА #1125 — «безопасное обслуживание». Клиентские контуры:
 * **ресурсы освобождаются, отказы не глотаются молча, копии правил — в одном
 * месте.**
 *
 * **Что было сломано (четыре находки, у каждой — причина).**
 *
 *   1. **Перетаскивание сайдбара «Менеджера Я.Диска» не освобождало
 *      ресурсы.** Слушатели `mousemove`/`mouseup` на `window` снимались только
 *      в обработчике `mouseup`. Размонтирование во время перетаскивания
 *      оставляло их висеть навсегда, а курсор `col-resize` на `body` — тем
 *      более: если кнопку отпустили **за пределами окна**, `mouseup` в браузер
 *      не приходит вовсе, и весь сайт дальше показывал курсор «ресайз».
 *   2. **Сохранение порядка плашек глотало отказы молча.** `Promise.all`
 *      отклоняется на первом неуспешном PATCH; остальные отказы становились
 *      необработанными, а их PATCH-и **уже применялись** — то есть порядок
 *      сохранялся наполовину, и оператор видел об этом одну ошибку из
 *      нескольких.
 *   3. **Разбор media-связи жил в копиях.** `mediaIdOf` / `previewFor` /
 *      `captionOf` были написаны побайтово одинаково в двух файлах
 *      (`PageEditor.client.tsx` и `ProjectGalleryEditor.client.tsx`), а путь
 *      раздачи `/api/media/file/{id}` — ещё в четырёх (включая производителя
 *      `collections/Media.ts`).
 *   4. **Опрос чата держал побочные эффекты внутри редьюсера.** В
 *      апдейтере `setMessages` стояли `setNewIds` и `setTimeout`: апдейтер
 *      React обязан быть чистым (в StrictMode он вызывается дважды), а таймер
 *      подсветки никогда не снимался и бивал в состояние размонтированного
 *      компонента.
 *
 * Тест проверяет **свойства** («отказ не теряется», «слушатель снят»,
 * «правило объявлено ровно в одном месте»), а не «файл существует».
 */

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

const read = (file: string) => readFileSync(file, 'utf8')

// Путь приводим к виду «a/b/c» — тест идёт и на Windows-машине, и на CI (ubuntu),
// где разделитель другой.
const relative = (file: string) => relativePath(SRC, file).split(/[\\/]/).join('/')

// Обход дерева исходников — ОДИН раз на файл теста: обход читает сотни файлов
// с диска, а повторять его в каждом `describe` незачем (и это нагружает
// соседние тесты при параллельном прогоне).
const SRC_FILES = walk(SRC)

const sourceOf = (path: string) => read(join(SRC, path))

// ---------------------------------------------------------------------------
// Ф1. Перетаскивание сайдбара: ресурсы освобождаются
// ---------------------------------------------------------------------------

type FakeEnv = SidebarResizeEnv & {
  listeners: Map<SidebarResizeEvent, Set<(event?: MouseEvent) => void>>
  cursor: string
  userSelect: string
  persisted: number[]
  fire: (type: SidebarResizeEvent, event?: MouseEvent) => void
  listenerCount: () => number
}

const makeEnv = (): FakeEnv => {
  const listeners = new Map<SidebarResizeEvent, Set<(event?: MouseEvent) => void>>()
  const env: FakeEnv = {
    listeners,
    cursor: '',
    userSelect: '',
    persisted: [],
    addListener: (type, listener) => {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeListener: (type, listener) => {
      listeners.get(type)?.delete(listener)
    },
    setCursor: (value) => {
      env.cursor = value
    },
    setUserSelect: (value) => {
      env.userSelect = value
    },
    persistWidth: (width) => {
      env.persisted.push(width)
    },
    fire: (type, event) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
    },
    listenerCount: () =>
      [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  }
  return env
}

const clampSidebar = (value: number) => Math.min(520, Math.max(240, value))

describe('#1125 — перетаскивание сайдбара: слушатели сняты, курсор восстановлен', () => {
  it('перетаскивание стартует с курсором «ресайз» и запретом выделения', () => {
    const env = makeEnv()
    startSidebarResize({
      startX: 100,
      startWidth: 300,
      clamp: clampSidebar,
      onWidth: () => undefined,
      env,
    })

    expect(env.cursor).toBe('col-resize')
    expect(env.userSelect).toBe('none')
  })

  it('ширина считается как раньше и зажимается в тот же диапазон', () => {
    const env = makeEnv()
    const widths: number[] = []
    startSidebarResize({
      startX: 100,
      startWidth: 300,
      clamp: clampSidebar,
      onWidth: (width) => widths.push(width),
      env,
    })

    env.fire('mousemove', { clientX: 150 } as MouseEvent)
    expect(widths).toEqual([350])

    env.fire('mousemove', { clientX: 900 } as MouseEvent)
    expect(widths.at(-1)).toBe(520)

    env.fire('mousemove', { clientX: 0 } as MouseEvent)
    expect(widths.at(-1)).toBe(240)
  })

  it('mouseup снимает всех слушателей, восстанавливает курсор и сохраняет ширину', () => {
    const env = makeEnv()
    startSidebarResize({
      startX: 100,
      startWidth: 300,
      clamp: clampSidebar,
      onWidth: () => undefined,
      env,
    })

    env.fire('mousemove', { clientX: 140 } as MouseEvent)
    env.fire('mouseup')

    expect(env.listenerCount()).toBe(0)
    expect(env.cursor).toBe('')
    expect(env.userSelect).toBe('')
    expect(env.persisted).toEqual([340])
  })

  it('размонтирование во время перетаскивания снимает слушателей и курсор', () => {
    const env = makeEnv()
    const widths: number[] = []
    const detach = startSidebarResize({
      startX: 100,
      startWidth: 300,
      clamp: clampSidebar,
      onWidth: (width) => widths.push(width),
      env,
    })

    // Размонтирование компонента: хук зовёт функцию снятия.
    detach()

    expect(env.listenerCount()).toBe(0)
    expect(env.cursor).toBe('')
    expect(env.userSelect).toBe('')

    // Ушедший обработчик больше не трогает состояние размонтированного компонента.
    env.fire('mousemove', { clientX: 400 } as MouseEvent)
    expect(widths).toEqual([])
    // И ширина не сохраняется: перетаскивание не завершилось, а не «сохранилось».
    expect(env.persisted).toEqual([])
  })

  it('отпускание кнопки за пределами окна (blur) завершает перетаскивание', () => {
    const env = makeEnv()
    startSidebarResize({
      startX: 100,
      startWidth: 300,
      clamp: clampSidebar,
      onWidth: () => undefined,
      env,
    })

    env.fire('blur')

    expect(env.listenerCount()).toBe(0)
    expect(env.cursor).toBe('')
    expect(env.userSelect).toBe('')
  })

  it('повторное снятие безвредно (идемпотентно)', () => {
    const env = makeEnv()
    const detach = startSidebarResize({
      startX: 100,
      startWidth: 300,
      clamp: clampSidebar,
      onWidth: () => undefined,
      env,
    })

    env.fire('mouseup')
    detach()

    expect(env.listenerCount()).toBe(0)
    expect(env.persisted).toEqual([300])
  })

  it('хук зовёт функцию снятия при размонтировании', () => {
    const source = sourceOf('components/YandexDiskManager/hooks/useYadiskLayoutControls.ts')

    expect(source).toContain('startSidebarResizeCore(')
    // Снятие при размонтировании и перед новым перетаскиванием.
    expect(source.match(/resizeCleanupRef\.current\?\.\(\)/g)?.length).toBeGreaterThanOrEqual(2)
  })
})

// ---------------------------------------------------------------------------
// Ф2. Сохранение порядка плашек: ни один отказ не теряется
// ---------------------------------------------------------------------------

describe('#1125 — порядок плашек: отказ не теряется молча', () => {
  it('обновления порядка считаются с шага 10 (прежнее правило)', () => {
    expect(buildOrderUpdates([{ id: 3 }, { id: 1 }, { id: 2 }])).toEqual([
      { id: 3, sortOrder: 10 },
      { id: 1, sortOrder: 20 },
      { id: 2, sortOrder: 30 },
    ])
  })

  it('форма сообщения об отказе прежняя', () => {
    expect(orderPatchError(7, 500, 'boom')).toBe('PATCH 7 500: boom')
  })

  it('текст ответа обрезается до 120 символов (прежнее правило)', () => {
    expect(orderPatchError(7, 500, 'x'.repeat(200))).toBe(`PATCH 7 500: ${'x'.repeat(120)}`)
  })

  it('единственный отказ показывается прежним сообщением', () => {
    expect(summarizeOrderFailures([{ id: 7, message: 'PATCH 7 500: boom' }])).toBe(
      'PATCH 7 500: boom',
    )
  })

  it('несколько отказов: видно ВСЕ несохранённые плашки, а не только первая', () => {
    const summary = summarizeOrderFailures([
      { id: 7, message: 'PATCH 7 500: boom' },
      { id: 9, message: 'PATCH 9 403: forbidden' },
    ])

    expect(summary).toContain('PATCH 7 500: boom')
    expect(summary).toContain('9 (PATCH 9 403: forbidden)')
  })

  it('без отказов сообщения нет', () => {
    expect(summarizeOrderFailures([])).toBe('')
  })

  it('сетка ждёт ВСЕ результатов (allSettled), а не падает на первом', () => {
    const source = sourceOf('app/(frontend)/EditableProjectsGrid.tsx')

    expect(source).toContain('Promise.allSettled(')
    expect(source).not.toContain('await Promise.all(')
    expect(source).toContain('summarizeOrderFailures(')
  })
})

// ---------------------------------------------------------------------------
// Ф3. Разбор media-связи и путь раздачи: одно место
// ---------------------------------------------------------------------------

describe('#1125 — media-связи и путь раздачи: одно место', () => {
  it('id достаётся независимо от глубины связи', () => {
    expect(mediaIdOf(123)).toBe(123)
    expect(mediaIdOf('123')).toBe('123')
    expect(mediaIdOf({ id: 5 })).toBe(5)
    expect(mediaIdOf(null)).toBeNull()
    expect(mediaIdOf(undefined)).toBeNull()
    expect(mediaIdOf({})).toBeNull()
  })

  it('URL превью — канонический путь раздачи; без связи — null', () => {
    expect(mediaPreviewUrl(7)).toBe('/api/media/file/7')
    expect(mediaPreviewUrl('7')).toBe('/api/media/file/7')
    expect(mediaPreviewUrl(null)).toBeNull()
  })

  it('подпись — строка; всё прочее → пустая строка', () => {
    expect(mediaCaptionOf('текст')).toBe('текст')
    expect(mediaCaptionOf('')).toBe('')
    expect(mediaCaptionOf(5)).toBe('')
    expect(mediaCaptionOf(null)).toBe('')
    expect(mediaCaptionOf(undefined)).toBe('')
  })

  it('путь раздачи прежний (публичный адрес, он же записан в doc.url)', () => {
    expect(mediaProxyUrl(9)).toBe('/api/media/file/9')
  })

  it('путь раздачи собирается ровно в одном файле проекта', () => {
    const offenders = SRC_FILES
      .filter((file) => read(file).includes('/api/media/file/${'))
      .map(relative)

    expect(offenders).toEqual(['utilities/mediaPath.ts'])
  })

  it('правило «id media-связи» объявлено ровно в одном файле', () => {
    const offenders = SRC_FILES
      .filter((file) => /const\s+mediaIdOf\s*=|function\s+mediaIdOf\s*\(/.test(read(file)))
      .map(relative)

    expect(offenders).toEqual(['components/InlineEdit/mediaValue.ts'])
  })

  it('правило «подпись media-связи» объявлено ровно в одном файле', () => {
    const offenders = SRC_FILES
      .filter((file) => /const\s+mediaCaptionOf\s*=|function\s+mediaCaptionOf\s*\(/.test(read(file)))
      .map(relative)

    expect(offenders).toEqual(['components/InlineEdit/mediaValue.ts'])
  })

  it('старые локальные копии правил убраны из редакторов', () => {
    const editors = [
      'components/InlineEdit/PageEditor.client.tsx',
      'components/InlineEdit/ProjectGalleryEditor.client.tsx',
      'components/InlineEdit/ProjectDetailEditor.client.tsx',
    ]

    for (const path of editors) {
      const source = sourceOf(path)
      expect(source, path).not.toMatch(/function\s+previewFor\s*\(/)
      expect(source, path).not.toMatch(/function\s+captionOf\s*\(/)
      expect(source, path).not.toMatch(/function\s+mediaIdOf\s*\(/)
      expect(source, path).not.toContain('/api/media/file/${')
    }
  })
})

// ---------------------------------------------------------------------------
// Ф4. Опрос чата: слияние чистое, таймеры снимаются
// ---------------------------------------------------------------------------

const message = (id: number): ChatMessage => ({
  id,
  authorName: 'Имя',
  body: `тело ${id}`,
  createdAt: `2026-12-03T10:00:0${id}.000Z`,
})

describe('#1125 — слияние сообщений чата: чистая функция', () => {
  it('новые сообщения добавляются в конец и попадают в «новые»', () => {
    const result = mergeMessages([message(1)], [message(2), message(3)])

    expect(result.merged.map((m) => m.id)).toEqual([1, 2, 3])
    expect(result.arrivedIds).toEqual([2, 3])
  })

  it('уже известные сообщения не дублируются', () => {
    const result = mergeMessages([message(1), message(2)], [message(2)])

    expect(result.merged.map((m) => m.id)).toEqual([1, 2])
    expect(result.arrivedIds).toEqual([])
  })

  it('дубликаты внутри одного ответа не добавляются дважды', () => {
    const result = mergeMessages([], [message(7), message(7)])

    expect(result.merged.map((m) => m.id)).toEqual([7])
    expect(result.arrivedIds).toEqual([7])
  })

  it('пустой ответ ничего не меняет', () => {
    const result = mergeMessages([message(1)], [])

    expect(result.merged.map((m) => m.id)).toEqual([1])
    expect(result.arrivedIds).toEqual([])
  })

  it('в компоненте нет побочных эффектов внутри редьюсера setMessages', () => {
    const source = sourceOf('components/Chat/ChatBoard.client.tsx')

    // Раньше слияние лежало в блоке `setMessages((prev) => { ... })`, а внутри
    // стояли setState и setTimeout. Теперь слияние — чистая функция снаружи.
    expect(source).not.toContain('setMessages((prev) => {')
    expect(source).toContain('mergeMessages(')
  })

  it('таймеры подсветки снимаются при размонтировании', () => {
    const source = sourceOf('components/Chat/ChatBoard.client.tsx')

    expect(source).toContain('highlightTimersRef')
    expect(source).toContain('clearTimeout(timer)')
  })
})
