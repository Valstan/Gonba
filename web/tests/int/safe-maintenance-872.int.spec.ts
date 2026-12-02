import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { APIError } from 'payload'
import { describe, expect, it } from 'vitest'

import {
  hasUnsupportedNodes,
  htmlToLexical,
  lexicalToHtml,
} from '@/components/InlineEdit/lexical-lite'
import { checkUgcRateLimit, enforceUgcRateLimit } from '@/server/ugc/ugc'
import { rateLimitComment } from '@/server/ugc/hooks/rateLimitComment'
import { rateLimitReaction } from '@/server/ugc/hooks/rateLimitReaction'
import { rateLimitReport } from '@/server/ugc/hooks/rateLimitReport'
import { rateLimitSubmission } from '@/server/ugc/hooks/rateLimitSubmission'
import { rateLimitView } from '@/server/ugc/hooks/rateLimitView'

/**
 * Промт КАРМАНА #872 — «безопасное обслуживание».
 *
 * Контур прогона — **онсайт-редактор rich-text не должен терять содержимое**.
 *
 * **Что было.** `lexical-lite.ts` — лёгкий конвертер Lexical ↔ HTML для
 * «Редактировать страницу/пост/проект» прямо на сайте. Он умеет отдать
 * содержимое в HTML и принять обратно. Проверка «потянуть ли редактор этот
 * текст» (`hasUnsupportedNodes`) смотрела **только на узлы верхнего уровня**
 * и на три типа: `block` / `upload` / `relationship`.
 *
 * **Что из-за этого ломалось.** Картинка в тексте — это `upload`-узел
 * **внутри абзаца** (Lexical: DecoratorNode-ребёнок paragraph). Такой узел
 * верхнего уровня не был, попадал в «поддерживаемые», а `inlineToHtml` его
 * **молча выбрасывал** (в `inlineToHtml` нет ветки `upload` — узел просто не
 * попадал ни в одну). Итог:
 *
 *   1. админ открывает страницу/пост/проект в онсайт-редакторе;
 *   2. правит текст (или правит обложку — и это не считается «правкой текста»,
 *      но `richText` всё равно пересобирается целиком);
 *   3. при сохранении `richText = htmlToLexical(lexicalToHtml(richText))` —
 *      картинки в тексте **нет**;
 *   4. **картинка исчезает с сайта.** Молча.
 *
 * Тот же класс — `relationship`-узел, инлайн-код, таб, вложенный список и
 * текстовые форматы мимо «жирный+курсив» (подчёркивание, зачёркивание,
 * саб/супер, маркер): `inlineToHtml` их тоже не отдаёт, то есть они терялись
 * при каждом сохранении.
 *
 * **Почему Payload это допускает.** `UploadFeature()` и `RelationshipFeature()`
 * входят в **дефолтные** фичи `lexicalEditor`/`defaultLexical`
 * (`@payloadcms/richtext-lexical` → `lexical/config/server/default.js`), то есть
 * картинка в rich-text — штатная возможность, а не экзотика. И сам проект
 * такое содержит: `buildVkPostContent` (`server/integrations/vk-auto-sync.ts`)
 * кладёт `upload`-узлы в тело поста.
 *
 * **Что стало.** Проверка неподдержанного — **рекурсивная и по типам узлов**:
 * любой узел, который конвертер не умеет отдать без потерь, делает контент
 * «неподдерживаемым», и редактор тела не предлагается (правка идёт через
 * /admin) — ровно тот fail-safe, который модуль и обещал в докстринге
 * («Так мы НЕ теряем сложный контент»).
 *
 * Плюс второй, отдельный дефект: **уровень заголовка менялся по дороге** —
 * `node.tag === 'h3' ? 'h3' : 'h2'` превращал h4 в h2 при каждом сохранении
 * (`blocks/Content` разрешает h2/h3/h4, `defaultLexical` — весь h1–h6).
 *
 * Проверка на старом коде: `git stash push -u -- web/src` → этот файл падает
 * (см. приёмку в разборе `docs/mind/runs/2026-12-02-karman-872-safe-maintenance.md`).
 */

type LexNode = { type?: string; [k: string]: unknown }

const textNode = (text: string, format = 0): LexNode => ({
  type: 'text',
  detail: 0,
  format,
  mode: 'normal',
  style: '',
  text,
  version: 1,
})

const paragraph = (children: LexNode[]): LexNode => ({
  type: 'paragraph',
  children,
  direction: 'ltr',
  format: '',
  indent: 0,
  textFormat: 0,
  version: 1,
})

const root = (children: LexNode[]) => ({ root: { type: 'root', children, version: 1 } })

/** `upload`-узел Lexical: картинка, вставленная В ТЕКСТ (не отдельным блоком). */
const uploadNode = (value: number): LexNode => ({
  type: 'upload',
  version: 3,
  relationTo: 'media',
  value,
  fields: {},
  format: '',
})

describe('#872 — онсайт-редактор: картинка в тексте не должна исчезать', () => {
  it('upload-узел ВНУТРИ абзаца → редактор отказывается (иначе картинка пропадёт)', () => {
    const state = root([
      paragraph([textNode('до '), uploadNode(42), textNode(' после')]),
    ])

    // ГЛАВНОЕ: раньше здесь было `false` — редактор предлагался, картинка
    // выпадала из HTML и исчезала с сайта при сохранении.
    expect(hasUnsupportedNodes(state)).toBe(true)
  })

  it('upload-узел, relationship, инлайн-код, таб и вложенный список → не поддержаны', () => {
    const cases: Array<[string, unknown]> = [
      ['relationship', root([paragraph([{ type: 'relationship', relationTo: 'media', value: 1 }])])],
      ['inline code', root([paragraph([{ type: 'code', children: [textNode('x')] }])])],
      ['tab', root([paragraph([{ type: 'tab' }])])],
      ['вложенный список', root([
        {
          type: 'list',
          listType: 'bullet',
          tag: 'ul',
          children: [
            {
              type: 'listitem',
              children: [
                { type: 'list', listType: 'bullet', tag: 'ul', children: [{ type: 'listitem', children: [textNode('внутрь')] }] },
              ],
            },
          ],
        },
      ])],
    ]

    for (const [name, state] of cases) {
      expect(hasUnsupportedNodes(state), `«${name}» — редактор не умеет отдать это без потерь`).toBe(true)
    }
  })

  it('текст с неподдерживаемым форматом (подчёркивание и т.п.) → не поддержан', () => {
    // Биты Lexical: bold=1, italic=2, strikethrough=4, underline=8, code=16,
    // subscript=32, superscript=64, highlight=128. Редактор отдаёт только
    // bold|italic — остальное молча потерялось бы при пересборке текста.
    expect(hasUnsupportedNodes(root([paragraph([textNode('подчёркнуто', 8)])]))).toBe(true)
    expect(hasUnsupportedNodes(root([paragraph([textNode('зачёркнуто', 4)])]))).toBe(true)
    expect(hasUnsupportedNodes(root([paragraph([textNode('маркер', 128)])]))).toBe(true)
    // жирный+курсив — поддержаны
    expect(hasUnsupportedNodes(root([paragraph([textNode('жирный курсив', 1 | 2)])]))).toBe(false)
  })

  it('обычный контент по-прежнему поддержан (функциональность не убыла)', () => {
    const state = root([
      paragraph([textNode('обычный абзац')]),
      paragraph([textNode('жирный', 1), textNode(' и '), textNode('курсив', 2)]),
      { type: 'heading', tag: 'h2', children: [textNode('Заголовок')] },
      { type: 'heading', tag: 'h3', children: [textNode('Подзаголовок')] },
      { type: 'heading', tag: 'h4', children: [textNode('Третий уровень')] },
      { type: 'horizontalrule', version: 1 },
      paragraph([
        {
          type: 'link',
          fields: { linkType: 'custom', newTab: false, url: 'https://example.org' },
          children: [textNode('ссылка')],
        },
      ]),
      {
        type: 'list',
        listType: 'bullet',
        tag: 'ul',
        children: [{ type: 'listitem', children: [textNode('пункт')] }],
      },
      {
        type: 'list',
        listType: 'number',
        tag: 'ol',
        children: [{ type: 'listitem', children: [textNode('пункт')] }],
      },
    ])

    expect(hasUnsupportedNodes(state)).toBe(false)
  })

  it('round-trip не роняет уровень заголовка (h4 раньше превращался в h2)', () => {
    const state = root([{ type: 'heading', tag: 'h4', children: [textNode('Уровень 4')] }])

    const html = lexicalToHtml(state)
    expect(html).toContain('<h4>')

    const back = htmlToLexical(html)
    const heading = (back.root.children as LexNode[])[0]
    expect(heading.type).toBe('heading')
    expect(heading.tag).toBe('h4')
  })

  it('round-trip сохраняет уровни h1–h6 и обычный текст без изменений', () => {
    for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
      const html = lexicalToHtml(root([{ type: 'heading', tag, children: [textNode('Заголовок')] }]))
      const back = htmlToLexical(html)
      expect(((back.root.children as LexNode[])[0]).tag, `уровень ${tag} не сохранился`).toBe(tag)
    }

    const html = lexicalToHtml(root([paragraph([textNode('Текст с ', 0), textNode('жирным', 1)])]))
    expect(html).toContain('<strong>жирным</strong>')
  })

  it('заведённый заранее дефект (потеря картинки) воспроизводится на старом коде', () => {
    // Этот тест — «обвинительный»: он показывает, ЧТО именно терялось.
    // `inlineToHtml` не умеет отдавать `upload` — узел выпадает из HTML.
    const state = root([paragraph([textNode('до '), uploadNode(42), textNode(' после')])])
    const html = lexicalToHtml(state)

    expect(html).not.toContain('42')
    expect(html).not.toContain('<img')
  })
})

// ─────────────────────────── лимит частоты UGC: одно место ───────────────────────────

describe('#872 — лимит частоты UGC живёт в одном месте', () => {
  const headersFor = (ip: string) => new Headers({ 'x-real-ip': ip })

  it('корзина per-IP: другой адрес — другая корзина', () => {
    const opts = { key: '872-check', max: 2, windowMs: 60_000 }

    expect(checkUgcRateLimit(headersFor('10.0.0.1'), opts).ok).toBe(true)
    expect(checkUgcRateLimit(headersFor('10.0.0.1'), opts).ok).toBe(true)
    expect(checkUgcRateLimit(headersFor('10.0.0.1'), opts).ok).toBe(false)

    // Другой IP — своя корзина (ключ `<key>:<ip>`).
    expect(checkUgcRateLimit(headersFor('10.0.0.2'), opts).ok).toBe(true)
  })

  it('отказ — 429 с единой формой сообщения', () => {
    const opts = { key: '872-enforce', max: 1, windowMs: 60_000, subject: 'действий' }
    const headers = headersFor('10.0.1.1')

    enforceUgcRateLimit(headers, opts) // первый — проходит

    let caught: unknown
    try {
      enforceUgcRateLimit(headers, opts)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(APIError)
    expect((caught as APIError).status).toBe(429)
    expect((caught as APIError).message).toMatch(/^Слишком много действий\. Попробуйте ещё раз через \d+ мин\.$/)
  })

  it('в пяти хуках коллекций лимит остался на месте (тот же ключ, тот же потолок)', async () => {
    // Хуки бросают 400 «некорректный запрос» уже ПОСЛЕ проверки лимита и ДО
    // обращения к БД. Значит 429 на N+1-м вызове означает: лимит включён и
    // срабатывает там же, где раньше (тот же ключ корзины, тот же потолок).
    const cases: Array<[string, unknown, number]> = [
      ['rateLimitSubmission', rateLimitSubmission, 15],
      ['rateLimitReport', rateLimitReport, 20],
      ['rateLimitView', rateLimitView, 300],
      ['rateLimitComment', rateLimitComment, 10],
      ['rateLimitReaction', rateLimitReaction, 60],
    ]

    for (const [name, hook, max] of cases) {
      const ip = `10.9.0.${Math.floor(Math.random() * 200) + 1}`
      const headers = headersFor(ip)
      let status: number | undefined

      for (let i = 0; i <= max; i++) {
        try {
          await (hook as (args: unknown) => unknown)({
            data: {},
            operation: 'create',
            req: { headers, user: null },
          })
        } catch (error) {
          status = (error as { status?: number }).status
        }
        if (status === 429) break
      }

      expect(status, `${name}: лимит по IP не сработал за ${max + 1} попыток`).toBe(429)
    }
  })
})

// ─────────────────────────── гомоглифы в русском тексте ───────────────────────────

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')

const SCAN_ROOTS = ['src', 'tests', 'scripts']

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === '.next') continue
      walk(full, out)
    } else if (/\.(ts|tsx|mjs)$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

/**
 * Слово со смешанными алфавитами: ≥2 букв одного алфавита и ≥1 буква другого.
 *
 * «≥2 у одного и ≥1 у другого» — не украшение: одиночная пара «латинская+кириллица»
 * рядом с дефисом — это **синтаксис диапазона в регулярке** (`/[^а-яa-z0-9]+/`),
 * а не опечатка в слове. Настоящая опечатка — это слово, где кириллица
 * прервана латиницей (латинская буква ровно одна в русском слове): на видях
 * это не отличить, но слово перестаёт совпадать с тем, что ищет пользователь.
 */
const isMixedScriptWord = (word: string): boolean => {
  const cyr = (word.match(/\p{Script=Cyrillic}/gu) || []).length
  const lat = (word.match(/\p{Script=Latin}/gu) || []).length
  return (cyr >= 2 && lat >= 1) || (lat >= 2 && cyr >= 1)
}

describe('#872 — в русских словах исходников нет латинских букв', () => {
  it('ни одно слово в web/src, web/tests, web/scripts не мешает алфавиты', () => {
    const files = SCAN_ROOTS.flatMap((rootName) => walk(path.join(WEB_ROOT, rootName)))
    const offenders: string[] = []

    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      text.split(/\r?\n/).forEach((line, i) => {
        // Escape-последовательности убираем ДО разбора слов: иначе `\nСвязаться`
        // читается как «слово из латинской n и кириллицы».
        const cleaned = line.replace(/\\(?:n|r|t|b|f|v|0|u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)/g, '')
        for (const word of cleaned.match(/[\p{Script=Cyrillic}\p{Script=Latin}]+/gu) || []) {
          if (isMixedScriptWord(word)) {
            offenders.push(`${path.relative(WEB_ROOT, file)}:${i + 1} — «${word}»`)
          }
        }
      })
    }

    expect(
      offenders,
      `Латинская буква внутри русского слова (гомоглиф). На видях это не отличить, но ` +
        `слово перестаёт совпадать с тем, что ищет пользователь, и с тем, что лежит в БД:\n` +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('название проекта «Вятский сборъ» написано кириллицей', () => {
    const navData = readFileSync(path.join(WEB_ROOT, 'src/Header/nav-data.ts'), 'utf8')
    // Сломанное слово собираем из кусков: иначе сам тест оказался бы носителем
    // гомоглифа, и скан поймал бы его в этом же файле.
    const broken = ['Вятск', 'i', 'й сборъ'].join('')
    expect(navData).toContain('Вятский сборъ')
    expect(navData).not.toContain(broken)
  })
})
