import { codeOf, relative } from './sourceTree'

/**
 * Правила внешнего слоя, проверяемые обходом серверного кода — **одно место**.
 *
 * **Почему.** Две проверки жили в двух разных гартах:
 *
 *   - «ответ, который мы выбрасываем, надо освободить» — в
 *     `safe-maintenance-1265.int.spec.ts`;
 *   - «обращение к внешнему сервису — с пределом ожидания» — в
 *     `safe-maintenance-1352.int.spec.ts`.
 *
 * Каждая — со своим разбором исходника, своей копией вспомогательных функций
 * и своей областью обхода. Это ровно тот класс, что канон проекта называет
 * «правило живёт в копиях»: правка правила в одном гарте не доезжает до
 * другого, а область обхода у них была общей лишь потому, что оба гарта
 * **случайно** завели общий модуль (см. `helpers/serverScope.ts`).
 *
 * **Что стало.** Сами проверки — здесь, а гарты их зовут. Правило объявлено
 * один раз, и «гарт #1366 — область = весь серверный код» проверяет те же
 * правила по **расширенной** области: то есть слепое место, найденное в
 * #1366, теперь **защищено тем же правилом**, а не отдельной копией.
 *
 * Модуль намеренно без vitest: это чистые функции над исходниками.
 */

/**
 * Текст ветки, которая начинается с проверки `!x.ok`: до конца `if`-блока либо
 * до конца однострочного утверждения.
 *
 * Именно **ветка**, а не весь файл: иначе проверка «тело прочитано»
 * satisfied-илась бы чужим `res.json()` из соседней ветки — и откат правки в
 * одной ветке остался бы зелёным (замер 05.12: так и вышло в первой версии
 * гарта).
 */
const branchAfter = (code: string, index: number): string => {
  let depth = 0
  let sawBlock = false
  for (let i = index; i < code.length && i < index + 600; i++) {
    const ch = code[i]
    if (ch === '{') {
      depth += 1
      sawBlock = true
      continue
    }
    if (ch === '}') {
      if (!sawBlock) return code.slice(index, i)
      depth -= 1
      if (depth === 0) return code.slice(index, i + 1)
      continue
    }
    if (ch === ';' && depth === 0) return code.slice(index, i + 1)
  }
  return code.slice(index, index + 600)
}

/**
 * Текст аргументов вызова: от открывающей скобки до парной закрывающей.
 *
 * Строки пропускаются целиком — иначе скобка внутри строки (`'a)b'`) сбила бы
 * счётчик и гарт смотрел бы не туда.
 */
const callArguments = (code: string, openParen: number): string => {
  let depth = 0
  let quote: string | null = null
  for (let i = openParen; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') {
      depth += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      if (depth === 0) return code.slice(openParen + 1, i)
    }
  }
  return code.slice(openParen + 1)
}

/**
 * Правило «ответ, который мы выбрасываем, надо освободить».
 *
 * Нарушитель — серверный файл, где ответ (`res`/`response`) получен через
 * `fetch` (или клиент поверх него) и в ветке `!x.ok` тело **ни прочитано, ни
 * освобождено**. Непрочитанное тело `Response` держит сокет занятым (в Node
 * `fetch` — undici).
 *
 * @param serverFiles серверные файлы (область — `helpers/serverScope.ts`)
 * @returns список нарушителей «файл → имя переменной»
 */
export const findDiscardedResponseOffenders = (serverFiles: readonly string[]): string[] => {
  const offenders: string[] = []

  for (const file of serverFiles) {
    const code = codeOf(file)

    // Переменные-ответы: то, что пришло из `fetch` (или клиента поверх него).
    const responseVars = new Set<string>()
    for (const match of code.matchAll(
      /\b(\w+)\s*=\s*await\s+(?:fetchYandexFile|yandexFetch|fetchImpl|fetch)\b/g,
    )) {
      responseVars.add(match[1] as string)
    }

    for (const name of responseVars) {
      for (const match of code.matchAll(new RegExp(`!${name}\\.ok`, 'g'))) {
        const branch = branchAfter(code, match.index)
        const readsBody = new RegExp(`${name}\\.(?:text|json|arrayBuffer|blob)\\(`).test(branch)
        const releases = branch.includes(`releaseResponseBody(${name})`)
        if (!readsBody && !releases) {
          offenders.push(`${relative(file)} → ${name}`)
        }
      }
    }
  }

  return offenders
}

/**
 * Вызовы `fetch` — но **не** `fetchWithResponseTimeout` и не `fetchYandexFile`.
 *
 * Имена с префиксом отсекаются требованием открывающей скобки сразу после
 * имени: в `fetchWithResponseTimeout(` после `fetch` идёт `W`, а не `(`.
 */
const FETCH_CALL = /(?<![\w$])(fetch|fetchImpl)\s*\(/g

/**
 * Правило «обращение к внешнему сервису — с пределом ожидания».
 *
 * Нарушитель — серверный файл, где `fetch`/`fetchImpl` вызван без `signal`
 * (то есть без предела ожидания), либо с `controller.signal`, у которого в
 * файле нет ни одного `controller.abort(...)` (то есть предел не
 * срабатывает никогда).
 *
 * @param serverFiles серверные файлы (область — `helpers/serverScope.ts`)
 * @param skipFile    файл, где правило неприменимо (сам примитив)
 * @returns список нарушителей «файл → вызов(…)»
 */
export const findUnboundedFetchOffenders = (
  serverFiles: readonly string[],
  skipFile: string,
): string[] => {
  const offenders: string[] = []

  for (const file of serverFiles) {
    const rel = relative(file)
    if (rel === skipFile) continue
    const code = codeOf(file)

    for (const match of code.matchAll(FETCH_CALL)) {
      const openParen = (match.index ?? 0) + match[0].length - 1
      const args = callArguments(code, openParen)

      const hasSignal = /\bsignal\s*:/.test(args)
      if (!hasSignal) {
        offenders.push(`${rel} → ${match[1]}(...)`)
        continue
      }
      // `signal: controller.signal` — предел есть только если контроллер
      // действительно обрывается по таймеру.
      if (/controller\.signal/.test(args) && !/controller\.abort\(/.test(code)) {
        offenders.push(`${rel} → ${match[1]}(...) без controller.abort()`)
      }
    }
  }

  return offenders
}
