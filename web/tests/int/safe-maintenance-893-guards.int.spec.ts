import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Промт КАРМАНА #893 — «безопасное обслуживание». Сторожевые гварды.
 *
 * В отличие от `safe-maintenance-893.int.spec.ts` (там проверяется поведение
 * новых модулей), этот файл **не импортирует ничего нового** — он смотрит в
 * исходники. Поэтому на старом коде он падает не «не найден модуль», а по
 * УТВЕРЖДЕНИЯМ: видно, где именно правило продублировано.
 *
 * Что он охраняет:
 *   1. таблица транслитерации VK — одна на весь `src` (иначе slug'ы снова
 *      разъедутся, и дубль поста вернётся);
 *   2. маршрут ручной публикации пользуется общим builder'ом slug и умеет
 *      узнавать пост по обоим семействам ключей;
 *   3. проверка роли в `src/access/*` — на общем механизме `hasAnyRole`;
 *   4. цена на сайте собирается только общим форматтером (никаких ручных
 *      `{product.price} {product.currency}`).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')
const SRC = path.join(WEB_ROOT, 'src')

const read = (...parts: string[]): string => readFileSync(path.join(SRC, ...parts), 'utf8')

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === '.next') continue
      walk(full, out)
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

describe('#893 — таблица транслитерации VK живёт в одном месте', () => {
  it('в src ровно одна таблица транслитерации — server/integrations/vkSlug.ts', () => {
    // Таблица узнаётся по плотной карте «кириллическая буква → латинская»:
    // в одной строке ключ вида `а: 'a'`. Настоящая таблица — их десятки.
    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const text = readFileSync(file, 'utf8')
      const pairs = text.match(/[а-яё]\s*:\s*'[a-z]+'/g) || []
      if (pairs.length >= 10) {
        offenders.push(path.relative(WEB_ROOT, file).replace(/\\/g, '/'))
      }
    }

    expect(
      offenders,
      'Таблица транслитерации продублирована. Каждая копия — это отдельное место, ' +
        'где slug VK-поста может разъехаться (и где появится дубль поста). ' +
        'Канон: server/integrations/vkSlug.ts.\n' +
        offenders.join('\n'),
    ).toEqual(['src/server/integrations/vkSlug.ts'])
  })

  it('маршрут ручной публикации берёт slug из общего builder, а не строит свой', () => {
    const route = read('app', 'api', 'vk-import', 'queue', '[id]', 'publish', 'route.ts')

    expect(route).toContain('vkPostSlug')
    // Отбор «этот VK-пост уже на сайте?» переехал в общий модуль
    // (промт КАРМАНА #1317): маршрут берёт его оттуда и не строит свой.
    expect(route).toContain('findPublishedVkPost')
    expect(route).not.toContain('matchesVkSlugFamily(')
    expect(route).not.toContain('translitMap')
    expect(route).not.toContain('toSlug')
  })

  it('автосинк тоже берёт slug из общего builder', () => {
    const autoSync = read('server', 'integrations', 'vk-auto-sync.ts')

    expect(autoSync).toContain("from './vkSlug'")
    expect(autoSync).toContain('vkPostSlug')
    // Тот же общий отбор «уже опубликован» (#1317) — копии правила не осталось.
    expect(autoSync).toContain('findPublishedVkPost')
    expect(autoSync).not.toContain('matchesVkSlugFamily(')
  })
})

describe('#893 — проверка роли в access/* идёт через общий механизм', () => {
  it('в src/access нет своей проверки роли — только hasAnyRole', () => {
    const offenders: string[] = []
    for (const file of walk(path.join(SRC, 'access'))) {
      const text = readFileSync(file, 'utf8')
      if (/roles\s*\.\s*includes/.test(text)) {
        offenders.push(path.relative(WEB_ROOT, file))
      }
    }

    expect(
      offenders,
      'Своя копия проверки роли: правило может разойтись с соседней. ' +
        'Механизм — server/auth/roles.ts (hasAnyRole); набор ролей остаётся на месте.\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('все правила доступа импортируют общий механизм', () => {
    const offenders: string[] = []
    for (const file of walk(path.join(SRC, 'access'))) {
      const name = path.basename(file)
      if (name === 'anyone.ts' || name === 'authenticatedOrPublished.ts') continue
      const text = readFileSync(file, 'utf8')
      if (!text.includes('hasAnyRole')) {
        offenders.push(path.relative(WEB_ROOT, file))
      }
    }

    expect(offenders, 'Правило доступа без общего механизма проверки роли:\n' + offenders.join('\n')).toEqual(
      [],
    )
  })
})

describe('#893 — цена на сайте собирается только общим форматтером', () => {
  it('в исходниках нет ручной сборки «цена + код валюты»', () => {
    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const text = readFileSync(file, 'utf8')
      const lines = text.split(/\r?\n/)
      lines.forEach((line, i) => {
        // `{product.price} {product.currency}` и близкие — ручная сборка цены.
        // Про блок «Прайс» (`blocks/Pricing`) не спорим: у него `price` — просто
        // число, а `unit` — свободный текст («за мастер-класс»), валюты там нет.
        if (/\{[a-zA-Z]+\.price\}\s*\{[a-zA-Z]+\.currency/.test(line)) {
          offenders.push(`${path.relative(WEB_ROOT, file)}:${i + 1} — ${line.trim()}`)
        }
      })
    }

    expect(
      offenders,
      'Цена собрана вручную: на сайте одна и та же цена показывается разными ' +
        'способами (а товар без цены печатает «null RUB»).\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('все места рендера цены пользуются utilities/formatPrice', () => {
    const renderers = [
      ['app', '(frontend)', 'shop', 'page.tsx'],
      ['app', '(frontend)', 'shop', '[slug]', 'page.tsx'],
      ['app', '(frontend)', 'services', 'page.tsx'],
      ['app', '(frontend)', 'services', '[slug]', 'page.tsx'],
      ['app', '(frontend)', 'sections', '[slug]', 'SectionDetailPage.tsx'],
      ['app', '(frontend)', 'projects', '[slug]', 'shop', 'page.tsx'],
      ['app', '(frontend)', 'projects', '[slug]', 'services', 'page.tsx'],
      ['components', 'Lavka', 'ProductCard.tsx'],
      ['components', 'Lavka', 'ServiceCard.tsx'],
    ]

    const offenders: string[] = []
    for (const parts of renderers) {
      const text = read(...parts)
      if (!text.includes('formatPrice')) {
        offenders.push(parts.join('/'))
      }
    }

    expect(offenders, 'Место рендера цены без общего форматтера:\n' + offenders.join('\n')).toEqual([])
  })
})
