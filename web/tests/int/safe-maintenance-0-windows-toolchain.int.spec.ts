import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Контур «машина владельца гоняет собственные гейты репозитория» (промт КАРМАНА
 * #0 «Безопасное обслуживание», прогон 14.12).
 *
 * **Что здесь охраняется.**
 *
 * 1. **Инвариант «файл с shebang обязан быть под правилом `eol=lf`».** CRLF в
 *    `.mjs` ломает две вещи: прямой запуск (`#!/usr/bin/env node` → `node\r` →
 *    «env: 'node\r': No such file or directory») и импорт такого файла в vitest
 *    (трансформ не срезает shebang у файла с CRLF → «SyntaxError: Invalid or
 *    unexpected token»). Правило `*.mjs text eol=lf` в `.gitattributes` — это
 *    единственное место, где живёт ответ; гарт не даёт ему потеряться.
 * 2. **Watchdog умеет запускать команду на Windows.** `npm` на Windows — это
 *    `npm.cmd`, а `spawn` не резолвит PATHEXT: без shell получаем
 *    `Error: spawn npm ENOENT`, то есть `npm run build` / `npm run test:int` не
 *    запускаются вовсе.
 *
 * **Маркеры — по признакам, а не по именам.** Наличие `shell` в опциях запуска
 *    проверяется как «запуск не полагается на резолв `.cmd`», а не как «в файле
 *    есть слово shell». Если watchdog однажды начнёт резолвить `.cmd` иначе
 *    (явным путём к `npm.cmd` вместо shell), маркер надо будет переписать —
 *    это тот же контракт, что у гартов «признак печати даты».
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../..')
const WATCHDOG = path.join(REPO_ROOT, 'web', 'scripts', 'run-with-watchdog.mjs')

/** Каталоги, которые не обходятся: зависимости, сборка, служебное. */
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'worktrees', '.turbo', 'dist'])

/** Правило `.gitattributes` вида `*.mjs text eol=lf` → расширение + атрибуты. */
type Rule = { pattern: string; attrs: string[] }

const readGitattributes = (): Rule[] =>
  readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [pattern, ...attrs] = line.split(/\s+/)
      return { pattern, attrs }
    })

/**
 * Глоб правил `.gitattributes` — как в gitignore: шаблон без `/` совпадает с
 * именем файла в любой папке, шаблон с `/` — с путём от корня репозитория.
 */
const globToRegExp = (pattern: string): RegExp => {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const glob = escaped
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*')
  return new RegExp(`^${glob}$`)
}

const matches = (rule: Rule, relativePath: string): boolean => {
  const target = rule.pattern.includes('/') ? relativePath : path.posix.basename(relativePath)
  return globToRegExp(rule.pattern).test(target)
}

const rulesFor = (rules: Rule[], relativePath: string): Rule[] =>
  rules.filter((rule) => matches(rule, relativePath))

/** Все отслеживаемые файлы репозитория с shebang в первой строке. */
const findShebangFiles = (): string[] => {
  const found: string[] = []

  const safeReaddir = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
  }

  const hasShebang = (absolute: string): boolean => {
    const head = new Uint8Array(2)
    let fd: number
    try {
      fd = openSync(absolute, 'r')
    } catch {
      return false
    }
    try {
      readSync(fd, head, 0, 2, 0)
    } catch {
      return false
    } finally {
      closeSync(fd)
    }
    return head[0] === 0x23 && head[1] === 0x21
  }

  const walk = (dir: string): void => {
    const entries = safeReaddir(dir)
    if (!entries) return

    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(absolute)
        continue
      }
      if (!entry.isFile()) continue
      if (hasShebang(absolute)) {
        found.push(path.relative(REPO_ROOT, absolute).split(path.sep).join('/'))
      }
    }
  }

  walk(REPO_ROOT)
  return found.sort()
}

describe('контур «машина владельца гоняет собственные гейты»', () => {
  it('каждый файл с shebang покрыт правилом eol=lf', () => {
    const rules = readGitattributes()
    const shebangFiles = findShebangFiles()

    expect(shebangFiles.length, 'shebang-файлы в репозитории — их ноль? гарт ослеп').toBeGreaterThan(0)

    const uncovered = shebangFiles.filter((file) => {
      const applied = rulesFor(rules, file)
      const lf = applied.some((rule) => rule.attrs.includes('text') && rule.attrs.includes('eol=lf'))
      const crlf = applied.some((rule) => rule.attrs.includes('eol=crlf'))
      return !lf || crlf
    })

    expect(
      uncovered,
      'Файлы с shebang без правила `text eol=lf` (или с конфликтующим `eol=crlf`): CRLF в них ломает и прямой запуск, и импорт в vitest.',
    ).toEqual([])
  })

  it('в .gitattributes есть правило `*.mjs text eol=lf`', () => {
    const rules = readGitattributes()
    const rule = rules.find((candidate) => candidate.pattern === '*.mjs')

    expect(rule, 'Правило `*.mjs text eol=lf` в .gitattributes пропало.').toBeDefined()
    expect(rule?.attrs).toContain('text')
    expect(rule?.attrs).toContain('eol=lf')
  })

  it('watchdog запускает команду, а не падает на резолве', () => {
    const source = readFileSync(WATCHDOG, 'utf8')

    // Флаг платформы выводится из process.platform, а выбор способа запуска —
    // из этого флага: иначе либо Windows-ветка пропала (машина владельца снова
    // без своих гейтов), либо `shell` забыли и spawn снова ищет `npm` как файл.
    const platformFlag = /isWindows\s*=\s*process\.platform\s*===\s*'win32'/.test(source)
    const spawnIsPlatformAware = /=\s*isWindows\s*\?/.test(source)

    expect(platformFlag, 'В watchdog нет флага платформы (process.platform === win32).').toBe(true)
    expect(spawnIsPlatformAware, 'Запуск команды в watchdog не зависит от платформы.').toBe(true)

    const shellValues = [...source.matchAll(/shell:\s*([^,\n}]+)/g)].map((match) => match[1].trim())

    expect(
      shellValues.length,
      'В опциях spawn нет `shell` — на Windows `npm` (это npm.cmd) не запустится: spawn не резолвит PATHEXT.',
    ).toBeGreaterThan(0)
    expect(
      shellValues.every((value) => value !== 'false'),
      '`shell: false` намертво — так Windows-машина остаётся без своих гейтов.',
    ).toBe(true)
  })

  it('watchdog живой: команда отрабатывает и отдаёт вывод', () => {
    const result = spawnSync(
      process.execPath,
      [WATCHDOG, '--max-ms=60000', '--', 'npm', '--version'],
      { encoding: 'utf8', timeout: 120000 },
    )

    expect(
      result.status,
      `watchdog не отработал: ${result.stderr ?? ''}${result.error?.message ?? ''}`,
    ).toBe(0)
    expect(result.stdout).toMatch(/\d+\.\d+\.\d+/)
  }, 120000)
})
