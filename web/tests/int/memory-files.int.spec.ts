import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Потолки служебных файлов памяти и управления сессией.
 *
 * **Решение владельца от 30.11** (письмо brain `2026-11-30-memory-file-ceilings-raised.md`,
 * D-265): потолки подняты, формат прежний — handoff остаётся стикером, всё, что
 * переживает две сессии, живёт в своём доме.
 *
 * **Зачем это машинная проверка, а не договорённость.** Потолок, который держит только
 * человек, через полгода перестаёт работать: файл растёт, никто не замечает, и «стикер»
 * незаметно превращается в журнал. Сторож — это тот же класс, что `check-next-peer.mjs`
 * (машинный гейт peer-диапазона) и `no-google-fonts-build-dependency` (гейт на
 * зависимость): правило, которое всегда зелёное, не проверяет ничего.
 *
 * **Числа — из письма brain, не придуманы здесь:**
 *   - `docs/SESSION_HANDOFF.md` — 64 КБ (сетка: «файл стал журналом») и ≤16 КБ на стикер;
 *   - `docs/PENDING_FOLLOWUPS.md` — 100 КБ (индекс «что заделано и что отложено»).
 *
 * **Что считается стикером.** Sticky note brain — «что сделано, что дальше, что нужно от
 * владельца». В нашем handoff это шапка (`Status`/`Updated`/`Branch`/`Last released
 * version`) + разделы «Текущая нитка» и «Следующий шаг». Всё, что ниже «## Контекст», —
 * это уже не стикер, а справочный хвост: он живёт в своём доме, но в пределах файла
 * место ещё есть.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../..')

const readDoc = (relativePath: string): string =>
  readFileSync(path.resolve(REPO_ROOT, relativePath), 'utf8')

const KB = 1024

/** Байт в КБ с округлением вниз — «16 КБ» значит «не больше 16 КБ». */
const toKb = (bytes: number): number => Math.floor(bytes / KB)

/**
 * Стикер = шапка + «Текущая нитка» + «Следующий шаг». Граница — заголовок «## Контекст»:
 * дальше начинается справочная часть, которая в лимит стикера не входит.
 */
const stickyBytes = (doc: string): number => {
  const contextAt = doc.indexOf('## Контекст')
  return (contextAt === -1 ? doc : doc.slice(0, contextAt)).length
}

describe('потолки служебных файлов памяти', () => {
  it('docs/SESSION_HANDOFF.md — стикер ≤16 КБ, файл ≤64 КБ', () => {
    const doc = readDoc('docs/SESSION_HANDOFF.md')
    const fileKb = toKb(Buffer.byteLength(doc, 'utf8'))
    const stickyKb = toKb(stickyBytes(doc))

    expect(
      stickyKb,
      `docs/SESSION_HANDOFF.md: стикер ${stickyKb} КБ — потолок 16 КБ. Всё, что не влезает, — в свой дом (docs/followups/).`,
    ).toBeLessThanOrEqual(16)

    expect(
      fileKb,
      `docs/SESSION_HANDOFF.md: файл ${fileKb} КБ — сетка 64 КБ («файл стал журналом»). Тело переноси в docs/followups/.`,
    ).toBeLessThanOrEqual(64)
  })

  it('docs/PENDING_FOLLOWUPS.md — индекс ≤100 КБ', () => {
    const doc = readDoc('docs/PENDING_FOLLOWUPS.md')
    const fileKb = toKb(Buffer.byteLength(doc, 'utf8'))

    expect(
      fileKb,
      `docs/PENDING_FOLLOWUPS.md: ${fileKb} КБ — потолок 100 КБ. Это индекс, тела пунктов — в docs/followups/.`,
    ).toBeLessThanOrEqual(100)
  })
})
