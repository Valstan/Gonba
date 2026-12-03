'use client'

import React, { useEffect } from 'react'

import type { Theme } from './types'

import { defaultTheme, getImplicitPreference, themeLocalStorageKey } from './shared'
import { themeIsValid } from './types'

/**
 * Провайдер темы — ставит `data-theme` на `<html>`.
 *
 * **Контекст React убран (промт КАРМАНА #1054).** Раньше провайдер отдавал
 * контекст `ThemeContext` (`theme` + `setTheme`), а его единственный читатель —
 * хук `useTheme` — **не вызывался нигде**: ни один компонент проекта не
 * переключает тему. То есть контекст был «живым, но не подключённым»: он
 * тащил состояние (`useState`), обработчик (`setTheme`) и тип
 * `ThemeContextType`, но читать их было некому.
 *
 * Что осталось и почему это не убыток функциональности:
 *
 *   - `data-theme` на `<html>` ставится **по-прежнему** — этим живёт тема на
 *     сайте (CSS по `data-theme` + `prefers-color-scheme`);
 *   - сохранённая тема из `localStorage['payload-theme']` **по-прежнему**
 *     читается и применяется — как в `InitTheme` (скрипт до отрисовки), так и
 *     здесь (после монтирования);
 *   - исчезла только возможность **изменить** тему из React-дерева — а её и не
 *     было: `setTheme` не вызывался ни разу.
 *
 * Если владельцу понадобится переключатель темы — это новая фича (свой
 * публичный маршрут), а не восстановление удалённого кода. Пункт в
 * `docs/followups/tech-debt.md`.
 */
export const ThemeProvider = ({ children }: { children: React.ReactNode }) => {
  useEffect(() => {
    let themeToSet: Theme = defaultTheme
    const preference = window.localStorage.getItem(themeLocalStorageKey)

    if (themeIsValid(preference)) {
      themeToSet = preference
    } else {
      const implicitPreference = getImplicitPreference()

      if (implicitPreference) {
        themeToSet = implicitPreference
      }
    }

    document.documentElement.setAttribute('data-theme', themeToSet)
  }, [])

  return <>{children}</>
}
