/**
 * Лёгкая конвертация rich-text (Lexical) ↔ HTML для on-site редактора.
 *
 * Поддерживает: абзацы, заголовки (h1–h6), жирный, курсив, ссылки,
 * маркированные/нумерованные списки, переносы строк. Этого хватает для ~95%
 * правок «на ходу».
 *
 * Всё остальное (блоки mediaBlock/banner/cta/code, upload, relationship,
 * вложенные списки, подчёркивание/зачёркивание/инлайн-код и пр.) считается
 * «неподдержанным»: тогда редактор тела не предлагается, а правка идёт
 * через /admin (см. hasUnsupportedNodes). Так мы НЕ теряем сложный контент.
 *
 * ⚠️ **Проверка неподдержанного рекурсивная и по типам узлов, а не «только
 * верхний уровень».** Раньше она смотрела лишь на `root.children` и по трём
 * типам (`block`/`upload`/`relationship`). Из-за этого **картинка внутри
 * абзаца** (`upload`-узел как inline-ребёнок `paragraph`) считалась
 * «поддерживаемой», а `inlineToHtml` её **молча выбрасывал**: картинка
 * исчезала из HTML, а при сохранении — из живой страницы (см. разбор
 * промта КАРМАНА #872). Тот же класс — узлы `relationship`, `code`, `tab`,
 * вложенный `list` и текстовые форматы мимо «жирный+курсив».
 *
 * Используется только в браузере (DOMParser) из client-компонента редактора.
 */

const FORMAT_BOLD = 1
const FORMAT_ITALIC = 2

/**
 * Бит-флаги форматирования текста, которые редактор умеет отдать в HTML и
 * принять обратно. Всё остальное (подчёркивание, зачёркивание, саб/супер,
 * маркер, инлайн-код) — **молча потерялось бы** при пересборке текста,
 * поэтому такой текст считается неподдерживаемым, а не «чинится на глаз».
 */
const SUPPORTED_TEXT_FORMAT = FORMAT_BOLD | FORMAT_ITALIC

type LexNode = { type?: string; [k: string]: unknown }
type LexRoot = { root?: { children?: LexNode[]; [k: string]: unknown } }

/** Уровень заголовка: h1–h6 (Lexical так умеет). Отсутствующий → 'h2' (дефолт Lexical). */
const headingTagOf = (node: LexNode): string => {
  const tag = typeof node.tag === 'string' ? node.tag : ''
  return /^h[1-6]$/.test(tag) ? tag : 'h2'
}

/** Заголовок с непригодным уровнем (не h1–h6 и не «пусто») → редактор его не умеет. */
const hasUnsupportedHeadingTag = (node: LexNode): boolean => {
  const tag = typeof node.tag === 'string' ? node.tag : ''
  return tag !== '' && !/^h[1-6]$/.test(tag)
}

/**
 * Есть ли в ИНЛАЙНОВОМ содержимом узел, который редактор не умеет отдать в
 * HTML без потерь. Именно здесь ловится `upload`/`relationship` внутри
 * абзаца (картинка в тексте) и вложенный список.
 */
function hasUnsupportedInline(children: unknown): boolean {
  if (!Array.isArray(children)) return false
  return children.some((raw) => {
    const node = (raw ?? {}) as LexNode
    const type = typeof node.type === 'string' ? node.type : ''
    if (type === 'text') {
      const format = typeof node.format === 'number' ? node.format : 0
      return (format & ~SUPPORTED_TEXT_FORMAT) !== 0
    }
    if (type === 'linebreak') return false
    if (type === 'link' || type === 'autolink') return hasUnsupportedInline(node.children)
    // upload / relationship / code / tab / quote / mark / overflow / list → мимо
    return true
  })
}

/** Есть ли в БЛОКЕ узел, который редактор не умеет отдать в HTML без потерь. */
function hasUnsupportedBlock(node: LexNode): boolean {
  const type = typeof node?.type === 'string' ? node.type : ''
  if (type === 'paragraph') return hasUnsupportedInline(node.children)
  if (type === 'heading') {
    if (hasUnsupportedHeadingTag(node)) return true
    return hasUnsupportedInline(node.children)
  }
  if (type === 'list') {
    const items = Array.isArray(node.children) ? (node.children as LexNode[]) : []
    return items.some((li) => {
      if (typeof li?.type === 'string' && li.type !== 'listitem') return true
      return hasUnsupportedInline(li?.children)
    })
  }
  if (type === 'horizontalrule') return false
  // Любой другой блочный тип (block / upload / relationship / quote / …) → мимо
  return true
}

/**
 * true, если контент содержит узлы, которые редактор не умеет отдать без потерь.
 *
 * Проверка рекурсивная: верхнего уровня мало — `upload` внутри абзаца тоже
 * нельзя отдать в HTML (иначе картинка исчезнет с сайта при сохранении).
 */
export function hasUnsupportedNodes(state: unknown): boolean {
  const root = (state as LexRoot)?.root
  if (!root || !Array.isArray(root.children)) return false
  return root.children.some(hasUnsupportedBlock)
}

export function isEmptyLexical(state: unknown): boolean {
  const root = (state as LexRoot)?.root
  return !root || !Array.isArray(root.children) || root.children.length === 0
}

// ---------------------------------------------------------------------------
// Lexical → HTML (для загрузки существующего контента в contentEditable)
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;')
}

function inlineToHtml(children: unknown): string {
  if (!Array.isArray(children)) return ''
  let out = ''
  for (const raw of children as LexNode[]) {
    const type = raw?.type
    if (type === 'text') {
      const text = escapeHtml(String(raw.text ?? ''))
      const fmt = typeof raw.format === 'number' ? raw.format : 0
      let html = text
      if (fmt & FORMAT_BOLD) html = `<strong>${html}</strong>`
      if (fmt & FORMAT_ITALIC) html = `<em>${html}</em>`
      out += html
    } else if (type === 'linebreak') {
      out += '<br>'
    } else if (type === 'link' || type === 'autolink') {
      const fields = (raw.fields as { url?: string } | undefined) ?? {}
      const url = escapeAttr(String(fields.url ?? '#'))
      out += `<a href="${url}">${inlineToHtml(raw.children)}</a>`
    }
  }
  return out
}

/** Сериализует Lexical-состояние в HTML для редактируемой области. */
export function lexicalToHtml(state: unknown): string {
  const root = (state as LexRoot)?.root
  if (!root || !Array.isArray(root.children)) return ''
  let out = ''
  for (const node of root.children) {
    const type = node?.type
    if (type === 'paragraph') {
      const inner = inlineToHtml(node.children)
      out += inner ? `<p>${inner}</p>` : '<p><br></p>'
    } else if (type === 'heading') {
      // Уровень сохраняем как есть (h1–h6). Раньше здесь стояло
      // `node.tag === 'h3' ? 'h3' : 'h2'` — то есть **h4 молча становился h2**:
      // заголовок менял уровень при каждом сохранении страницы. `blocks/Content`
      // разрешает h2/h3/h4, `defaultLexical` (projects.description, posts.content) —
      // весь диапазон h1–h6, так что уровень надо просто не терять.
      const tag = headingTagOf(node)
      out += `<${tag}>${inlineToHtml(node.children)}</${tag}>`
    } else if (type === 'list') {
      const tag = node.tag === 'ol' || node.listType === 'number' ? 'ol' : 'ul'
      const items = Array.isArray(node.children) ? (node.children as LexNode[]) : []
      const lis = items.map((li) => `<li>${inlineToHtml(li.children)}</li>`).join('')
      out += `<${tag}>${lis}</${tag}>`
    } else if (type === 'horizontalrule') {
      out += '<hr>'
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// HTML → Lexical (для сохранения отредактированного contentEditable)
// ---------------------------------------------------------------------------

function textNode(text: string, format: number): LexNode {
  return { type: 'text', detail: 0, format, mode: 'normal', style: '', text, version: 1 }
}

function serializeInline(el: Node, inheritedFormat: number): LexNode[] {
  const result: LexNode[] = []
  el.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = child.textContent ?? ''
      if (text.length > 0) result.push(textNode(text, inheritedFormat))
      return
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return
    const e = child as HTMLElement
    const tag = e.tagName.toLowerCase()
    if (tag === 'br') {
      result.push({ type: 'linebreak', version: 1 })
      return
    }
    if (tag === 'strong' || tag === 'b') {
      result.push(...serializeInline(e, inheritedFormat | FORMAT_BOLD))
      return
    }
    if (tag === 'em' || tag === 'i') {
      result.push(...serializeInline(e, inheritedFormat | FORMAT_ITALIC))
      return
    }
    if (tag === 'a') {
      const url = e.getAttribute('href') || '#'
      result.push({
        type: 'link',
        fields: { linkType: 'custom', newTab: false, url },
        children: serializeInline(e, inheritedFormat),
        direction: 'ltr',
        format: '',
        indent: 0,
        version: 2,
      })
      return
    }
    // Прочие inline-обёртки (span и т.п.) — раскрываем содержимое.
    result.push(...serializeInline(e, inheritedFormat))
  })
  return result
}

function paragraphNode(children: LexNode[]): LexNode {
  return {
    type: 'paragraph',
    children: children.length ? children : [],
    direction: 'ltr',
    format: '',
    indent: 0,
    textFormat: 0,
    version: 1,
  }
}

function listNode(tag: 'ul' | 'ol', el: HTMLElement): LexNode {
  const items: LexNode[] = []
  let value = 1
  el.querySelectorAll(':scope > li').forEach((li) => {
    items.push({
      type: 'listitem',
      value: value++,
      children: serializeInline(li, 0),
      direction: 'ltr',
      format: '',
      indent: 0,
      version: 1,
    })
  })
  return {
    type: 'list',
    listType: tag === 'ol' ? 'number' : 'bullet',
    start: 1,
    tag,
    children: items,
    direction: 'ltr',
    format: '',
    indent: 0,
    version: 1,
  }
}

/** Разбирает HTML из contentEditable в Lexical-состояние. */
export function htmlToLexical(html: string): { root: LexNode } {
  const children: LexNode[] = []
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const body = doc.body

  const pushParagraphFromInline = (node: Node) => {
    const inline = serializeInline(node, 0)
    // Пустой абзац сохраняем как есть: «пропускать пустые» обещала формулировка
    // комментария, но код этого не делал — комментарий врал, а менять поведение
    // (выкидывать пустые абзацы из текста) здесь нечем: при сохранении это
    // тихо убрало бы отступы, набранные автором.
    children.push(paragraphNode(inline))
  }

  body.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = (child.textContent ?? '').trim()
      if (text) children.push(paragraphNode([textNode(text, 0)]))
      return
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return
    const e = child as HTMLElement
    const tag = e.tagName.toLowerCase()
    if (tag === 'p' || tag === 'div') {
      pushParagraphFromInline(e)
    } else if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
      children.push({
        type: 'heading',
        // Уровень — как в HTML (раньше h1→'h2' и h4→'h3', то есть уровень
        // менялся по дороге; теперь round-trip сохраняет его).
        tag,
        children: serializeInline(e, 0),
        direction: 'ltr',
        format: '',
        indent: 0,
        version: 1,
      })
    } else if (tag === 'ul') {
      children.push(listNode('ul', e))
    } else if (tag === 'ol') {
      children.push(listNode('ol', e))
    } else if (tag === 'hr') {
      children.push({ type: 'horizontalrule', version: 1 })
    } else if (tag === 'br') {
      children.push(paragraphNode([]))
    } else {
      // Неизвестный блок — сохраняем как абзац с его текстом, чтобы не терять.
      pushParagraphFromInline(e)
    }
  })

  if (children.length === 0) children.push(paragraphNode([]))

  return {
    root: {
      type: 'root',
      children,
      direction: 'ltr',
      format: '',
      indent: 0,
      version: 1,
    },
  }
}
