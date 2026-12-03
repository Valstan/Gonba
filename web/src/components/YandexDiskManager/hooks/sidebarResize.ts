/**
 * Перетаскивание ширины сайдбара «Менеджера Я.Диска» — **жизненный цикл
 * перетаскивания в одном месте**, без React и без прямых обращений к `window`.
 *
 * **Что было не так (промт КАРМАНА #1125).** Хук
 * `useYadiskLayoutControls.ts` навешивал `mousemove`/`mouseup` на `window` и
 * снимал их **только** в обработчике `mouseup`. Отсюда два дефекта:
 *
 *   1. **Ресурсы не освобождались.** Если компонент размонтировался (или
 *      пользователь ушёл со страницы) во время перетаскивания, слушатели
 *      оставались висеть на `window` навсегда, а ушедший обработчик продолжал
 *      дёргать `setSidebarWidth` уже размонтированного компонента.
 *   2. **Курсор оставался «ресайзом».** `document.body.style.cursor =
 *      'col-resize'` ставился на `mousedown` и снимался только на `mouseup`.
 *      Если кнопку отпустили **за пределами окна** браузера, `mouseup` в
 *      браузер не приходит вовсе — и весь сайт дальше показывал курсор
 *      «ресайз», а `userSelect: none` оставалось на `body`.
 *
 * **Что стало.** Снятие перетаскивания — **явная функция**, которую хук
 * зовёт и по `mouseup`, и при размонтировании. Курсор и выделение
 * восстанавливаются в обоих путях. Плюс `blur` — окно потеряло фокус (тот же
 * «отпустил за пределами окна»), и это тоже завершает перетаскивание.
 *
 * **Проверяемость.** Браузерное API **внедряется**, поэтому «слушатели
 * сняты» и «курсор восстановлен» проверяются тестом напрямую, а не «на глаз»
 * (ровно тот приём, что в #1028 для object-URL очереди «Народной ленты»).
 *
 * **Поведение прежнее:** ширина считается как `startWidth + (clientX - startX)`
 * и зажимается тем же диапазоном, сохранение в localStorage — при отпускании
 * кнопки, как было.
 */

/** Типы событий, на которые подписан перетаскиватель. */
export type SidebarResizeEvent = 'mousemove' | 'mouseup' | 'blur'

/** Браузерное API, нужное перетаскиванию (внедряется — ради теста). */
export type SidebarResizeEnv = {
  addListener: (type: SidebarResizeEvent, listener: (event?: MouseEvent) => void) => void
  removeListener: (type: SidebarResizeEvent, listener: (event?: MouseEvent) => void) => void
  /** Курсор на `body` (`''` — обычный курсор). */
  setCursor: (value: string) => void
  /** Выделение текста на `body` (`'none'` — запрещено). */
  setUserSelect: (value: string) => void
  /** Сохранить ширину (в localStorage). */
  persistWidth: (width: number) => void
}

export type SidebarResizeOptions = {
  /** Координата начала перетаскивания (`clientX` в `mousedown`). */
  startX: number
  /** Ширина на момент начала перетаскивания. */
  startWidth: number
  /** Зажим ширины в допустимый диапазон. */
  clamp: (value: number) => number
  /** Сообщить новую ширину (в хук). */
  onWidth: (width: number) => void
  env: SidebarResizeEnv
}

/**
 * Начать перетаскивание.
 *
 * Возвращает **функцию снятия**: её зовут и обработчик `mouseup`/`blur`, и
 * хук — при размонтировании. Функция идемпотентна: повторный вызов ничего не
 * ломает (слушатели сняты, курсор восстановлен).
 */
export const startSidebarResize = (options: SidebarResizeOptions): (() => void) => {
  const { startX, startWidth, clamp, onWidth, env } = options

  let width = startWidth
  let finished = false

  env.setCursor('col-resize')
  env.setUserSelect('none')

  const onMouseMove = (event?: MouseEvent) => {
    const delta = (event?.clientX ?? startX) - startX
    width = clamp(startWidth + delta)
    onWidth(width)
  }

  const removeListeners = () => {
    env.removeListener('mousemove', onMouseMove)
    env.removeListener('mouseup', onMouseUp)
    env.removeListener('blur', onMouseUp)
  }

  const onMouseUp = () => {
    if (finished) return
    finished = true
    env.setCursor('')
    env.setUserSelect('')
    env.persistWidth(width)
    removeListeners()
  }

  env.addListener('mousemove', onMouseMove)
  env.addListener('mouseup', onMouseUp)
  // Отпустили кнопку ЗА пределами окна: событие 'mouseup' в браузер не
  // приходит, и без 'blur' перетаскивание не завершилось бы никогда.
  env.addListener('blur', onMouseUp)

  return () => {
    if (finished) return
    finished = true
    env.setCursor('')
    env.setUserSelect('')
    removeListeners()
  }
}
