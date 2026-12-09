'use client'

import type { Theme } from '@/providers/Theme/types'

import { useHeaderTheme } from '@/providers/HeaderTheme'
import React, { useEffect } from 'react'

/**
 * Ставит шапке ту тему, которую выбрала страница.
 *
 * **Почему это один компонент, а не пять копий.** Пять маршрутов — `[slug]`,
 * `posts`, `posts/[slug]`, `posts/page/[pageNumber]`, `search` — держали у себя
 * байт-в-байт одинаковый `page.client.tsx` с одной логикой: «позвони
 * `setHeaderTheme` в эффекте». Копии **уже разошлись**: четыре ставят `light`,
 * а `posts/[slug]` — `dark` (у поста под шапкой тёмный герой). То есть правка
 * логики в одной копии не доезжала до остальных, а «какая тема у какой
 * страницы» знали только сами копии — по одному файлу на маршрут.
 *
 * Теперь логика одна (здесь), а **тема остаётся свойством страницы**: маршрут
 * передаёт её явно, и видно это прямо в `page.tsx` — рядом с разметкой.
 *
 * **Поведение прежнее, один в один:** тема ставится в эффекте при
 * монтировании и **не сбрасывается** при размонтировании — так и было. Сброс
 * при уходе со страницы — отдельное решение владельца, а не обслуживание.
 */
export const HeaderThemeSetter: React.FC<{ theme: Theme }> = ({ theme }) => {
  const { setHeaderTheme } = useHeaderTheme()

  useEffect(() => {
    setHeaderTheme(theme)
  }, [setHeaderTheme, theme])

  return <React.Fragment />
}

// Раньше здесь стоял ещё и `export default HeaderThemeSetter` — **мёртвый
// дубль** именованного экспорта выше: все пять мест, которые ставят тему
// шапке, берут **именованную** форму (`import { HeaderThemeSetter }`), а
// дефолтный импорт не используется нигде. Удалён как дублирующий экспорт.
