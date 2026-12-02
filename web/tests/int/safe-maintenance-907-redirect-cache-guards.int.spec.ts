import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Промт КАРМАНА #907 — «безопасное обслуживание». Сторожевые гварды контура
 * «редиректы и кэш».
 *
 * Файл **не импортирует** ничего нового из приложения — он смотрит в исходники.
 * Поэтому на старом коде он падает не «модуль не найден», а **по утверждению**:
 * видно, где именно правило продублировано или забыто.
 *
 * Что он охраняет:
 *   1. тег кэша списка редиректов и тег кэша документа объявлены **в одном
 *      месте** — иначе «кто кладёт» и «кто сбрасывает» разъедутся (ровно этим
 *      карта сайта и замерла в #872);
 *   2. список коллекций — целей редиректа — тоже один: его читает и конфиг
 *      плагина, и общее ядро хуков;
 *   3. у коллекции редиректов подключён хук **удаления** (удалённый редирект
 *      не должен продолжать работать);
 *   4. правила «документ изменился ⇒ устарел его кэш» и «цель редиректа
 *      изменилась ⇒ устарел список редиректов» живут в **общем ядре**, а не в
 *      копиях хуков коллекций.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')
const SRC = path.join(WEB_ROOT, 'src')

const read = (...parts: string[]): string => readFileSync(path.join(SRC, ...parts), 'utf8')

/**
 * Убирает комментарии, чтобы гвард смотрел на **код**, а не на текст.
 *
 * Без этого гвард ловил бы сам себя: в докстрингах объясняется, какие правила
 * были до правки, — и это выглядело бы как нарушение. Комментарий — не правило;
 * правило — то, что исполняется.
 */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === '.next') continue
      walk(full, out)
    } else if (/\.(ts|tsx|cjs|mjs|js)$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

const CANON = path.join('utilities', 'cacheTags.ts')

describe('#907 — теги кэша объявлены в одном месте', () => {
  it('общий модуль тегов кэша существует', () => {
    expect(
      existsSync(path.join(SRC, CANON)),
      'Нет общего модуля тегов кэша — теги снова разъедутся между тем, кто ' +
        'кладёт запись в кэш, и тем, кто её сбрасывает.',
    ).toBe(true)
  })

  it('тег списка редиректов не написан строкой вне общего модуля', () => {
    const patterns = [
      /safeRevalidateTag\(\s*['"]redirects['"]/,
      /tags\s*:\s*\[\s*['"]redirects['"]/,
      /\[\s*['"]redirects['"]\s*\]/,
    ]

    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const relative = path.relative(WEB_ROOT, file).replace(/\\/g, '/')
      if (relative === `src/${CANON.split(path.sep).join('/')}`) continue
      const text = stripComments(readFileSync(file, 'utf8'))
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          offenders.push(relative)
          break
        }
      }
    }

    expect(
      offenders,
      'Тег кэша редиректов написан руками: производитель и сбрасыватель могут ' +
        'разъехаться, и кэш замернет (как карта сайта в #872).\n' + offenders.join('\n'),
    ).toEqual([])
  })

  it('личный тег кэша документа не собирается руками вне общего модуля', () => {
    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const relative = path.relative(WEB_ROOT, file).replace(/\\/g, '/')
      if (relative === `src/${CANON.split(path.sep).join('/')}`) continue
      const text = stripComments(readFileSync(file, 'utf8'))
      if (/\$\{collection\}_\$\{id\}/.test(text)) {
        offenders.push(relative)
      }
    }

    expect(
      offenders,
      'Тег кэша документа собирается руками: формат разъедется с тем, который ' +
        'сбрасывает ядро хуков, и запись останется жить.\n' + offenders.join('\n'),
    ).toEqual([])
  })
})

describe('#907 — кэш списка редиректов не бессмертный', () => {
  it('у кэша есть срок по времени — страховка, если тег забудут сбросить', () => {
    const text = stripComments(read('utilities', 'getRedirects.ts'))

    expect(text).toContain('revalidate:')
  })

  it('у ключа кэша есть версия — старая запись на диске не переживёт деплой', () => {
    const text = stripComments(read('utilities', 'getRedirects.ts'))

    expect(text).toContain('REDIRECTS_CACHE_KEY_VERSION')
  })
})

describe('#907 — список целей редиректа один', () => {  it('конфиг плагина берёт коллекции из общего модуля', () => {
    const text = stripComments(read('plugins', 'index.ts'))

    expect(text).toContain('REDIRECT_TARGET_COLLECTIONS')
    expect(text).not.toMatch(/collections\s*:\s*\[\s*'pages'\s*,\s*'posts'\s*\]/)
  })

  it('ядро хуков спрашивает список целей у общего модуля, а не знает его сам', () => {
    const text = stripComments(read('utilities', 'revalidateHooks.ts'))

    expect(text).toContain('isRedirectTarget')
    expect(text).toMatch(/from '\.\/cacheTags'/)
    expect(text).not.toMatch(/\[\s*'pages'\s*,\s*'posts'\s*\]/)
  })
})

describe('#907 — удаление редиректа сбрасывает кэш', () => {
  it('у коллекции редиректов подключён хук удаления', () => {
    const text = stripComments(read('plugins', 'index.ts'))

    expect(text).toContain('afterDelete')
    expect(text).toContain('revalidateRedirectsDelete')
  })

  it('хук удаления редиректов существует и сбрасывает тег', () => {
    const text = stripComments(read('hooks', 'revalidateRedirects.ts'))

    expect(text).toContain('revalidateRedirectsDelete')
    expect(text).toContain('REDIRECTS_CACHE_TAG')
  })
})

describe('#907 — правила про кэш живут в общем ядре', () => {
  it('ядро сбрасывает личный тег кэша документа и тег списка редиректов', () => {
    const text = stripComments(read('utilities', 'revalidateHooks.ts'))

    expect(text).toContain('documentCacheTag')
    expect(text).toContain('REDIRECTS_CACHE_TAG')
  })

  it('спеки коллекций называют свою коллекцию (ядру нужен слаг)', () => {
    const specs: Array<[string[], string]> = [
      [['collections', 'Posts', 'hooks', 'revalidatePost.ts'], 'posts'],
      [['collections', 'Pages', 'hooks', 'revalidatePage.ts'], 'pages'],
      [['collections', 'Projects', 'hooks', 'revalidateProject.ts'], 'projects'],
    ]

    const offenders: string[] = []
    for (const [parts, collection] of specs) {
      const text = stripComments(read(...parts))
      if (!text.includes(`collection: '${collection}'`)) {
        offenders.push(parts.join('/'))
      }
    }

    expect(
      offenders,
      'Спека коллекции без своего слага: ядро не знает, чей тег кэша сбрасывать.\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('хук коллекции не сбрасывает теги кэша руками (это дело ядра)', () => {
    const specs: string[][] = [
      ['collections', 'Posts', 'hooks', 'revalidatePost.ts'],
      ['collections', 'Pages', 'hooks', 'revalidatePage.ts'],
      ['collections', 'Projects', 'hooks', 'revalidateProject.ts'],
    ]

    const offenders: string[] = []
    for (const parts of specs) {
      const text = stripComments(read(...parts))
      if (text.includes('safeRevalidateTag')) {
        offenders.push(parts.join('/'))
      }
    }

    expect(
      offenders,
      'Копия правила сброса в хуке коллекции: правила разъедутся между ' +
        'коллекциями.\n' + offenders.join('\n'),
    ).toEqual([])
  })
})
