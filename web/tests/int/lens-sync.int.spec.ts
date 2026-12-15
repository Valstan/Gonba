import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  LENS_FILE,
  checkLens,
  missingLensPaths,
  undescribedSubsystems,
} from './helpers/lensSync'

/**
 * Гейт «линза совпадает с кодом» (промт КАРМАНА #0, «Безопасное обслуживание»).
 *
 * **Зачем.** Правило «изменился проект — изменилась линза» (`AGENTS.md` → «Система мозга
 * проекта») объявлено обязательным, но исполняется человеком, а человек забывает: линза
 * молча устаревает, и читатель идёт по пути, которого нет. Проверка линзы **человеком**
 * всегда зелёная — она ничего не проверяет.
 *
 * **Что проверяется — форма, не смысл:**
 *
 * 1. **путь из линзы существует** — иначе читатель идёт по несуществующему пути;
 * 2. **каждая подсистема кода описана в линзе** — иначе карта молча отстала от кода.
 *
 * Смысл описания читается глазами; машина ловит только расхождение формы.
 *
 * **Правило живёт в одном месте** — `helpers/lensSync.ts`. Правило, размазанное по
 * тесту и по скрипту, разъезжается: правка одного места не доедет до другого (тот же
 * класс, что «две реализации одного и того же»).
 *
 * **Красный гейт означает «правь линзу», а не «отключи гейт».** Линза правится тем же
 * PR, что меняет код.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Корень репозитория: `web/tests/int` → `web/tests` → `web` → корень. */
const REPO_ROOT = path.resolve(HERE, '../../..')

const lens = readFileSync(path.join(REPO_ROOT, LENS_FILE), 'utf8')

describe('линза проекта совпадает с кодом (промт КАРМАНА #0)', () => {
  it('каждый путь, упомянутый в линзе, существует', () => {
    const { missingPaths } = checkLens(REPO_ROOT, lens)

    expect(
      missingPaths,
      'Путь из линзы не существует. Правило «изменился проект — изменилась линза»: ' +
        `правь ${LENS_FILE} тем же заданием, что меняет код.`,
    ).toEqual([])
  })

  it('каждая подсистема кода описана в линзе', () => {
    const { undescribedSubsystems: undescribed } = checkLens(REPO_ROOT, lens)

    expect(
      undescribed,
      'Новая подсистема не попала в линзу. Карта обязана расти вместе с кодом — иначе ' +
        `линза устаревает тихо (правило в AGENTS.md → «Система мозга проекта»). Правь ${LENS_FILE}.`,
    ).toEqual([])
  })

  it('гейт ловит расхождение, а не просто повторяет линзу', () => {
    // Эталонный пример: настоящий путь, выдуманный путь и одна описанная подсистема.
    const synthetic = [
      '`web/src/utilities/formatDate.ts`',
      '`web/src/utilities/несуществующий-модуль.ts`',
      '`web/src/server/ugc/`',
    ].join('\n')

    const missing = missingLensPaths(REPO_ROOT, synthetic)
    expect(missing).toContain('web/src/utilities/несуществующий-модуль.ts')
    expect(missing).not.toContain('web/src/utilities/formatDate.ts')

    const undescribed = undescribedSubsystems(REPO_ROOT, synthetic)
    expect(undescribed).not.toContain('web/src/server/ugc')
    expect(undescribed).toContain('web/src/collections')
  })
})
