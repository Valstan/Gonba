import { join, relative as relativePath } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  findDiscardedResponseOffenders,
  findUnboundedFetchOffenders,
} from './helpers/serverRules'
import {
  legacyServerFiles,
  serverFileRels,
  serverFiles,
} from './helpers/serverScope'
import { codeOf, relative, srcFiles, walk } from './helpers/sourceTree'

/** Корень `web/` — от него считаем пути тестов. */
const WEB_ROOT = join(__dirname, '..', '..')

/** Все файлы тестов — область проверки «правило объявлено в одном месте». */
const testFiles = walk(join(WEB_ROOT, 'tests'), ['.ts', '.tsx'])

const testRelative = (file: string): string =>
  relativePath(WEB_ROOT, file).split(/[\\/]/).join('/')

/**
 * Промт КАРМАНА #1366 — «безопасное обслуживание». Область действия правила:
 * **гарт должен видеть весь серверный код, а не четверть его.**
 *
 * **Класс дефекта — «область гарта ≠ область дефекта», во второй раз.**
 *
 * 1. **Область определялась эвристикой по каталогам.** `helpers/serverScope.ts`
 *    объявлял серверскими четыре каталога (`server/`, `app/api/`,
 *    `app/yadisk-api/`, `endpoints/`) и файлы с маркером серверного рантайма
 *    Next (`next/headers`, `next/server`, `next/cache`). Замер: **106 файлов из
 *    426**. То есть гарты «предел ожидания ответа» и «ответ, который
 *    выбрасывают, надо освободить» проверяли **четверть** кода, который эти
 *    правила касаются, — и были честно зелёные.
 *
 *    За пределами области оставались **серверные компоненты Next**
 *    (`app/(frontend)/…/page.tsx` — по умолчанию серверный код, и он не
 *    обязан импортировать `next/headers`), **сторона Payload**
 *    (`payload.config.ts`, `collections/`, `globals/`, `hooks/`) и общие
 *    модули, исполняемые на сервере (`utilities/withRetry.ts`).
 *
 *    Это ровно тот урок, что закрыт в #1352 («область проверки должна
 *    совпадать с областью действия»), — только на уровень выше: там область
 *    расширили от каталогов к «каталог **или** маркер рантайма», и этого не
 *    хватило.
 *
 * 2. **Обход дерева исходников был написан 14 раз** — в `helpers/serverScope.ts`
 *    и ещё в тринадцати тестовых файлах. Копии **разошлись**: две сигнатуры,
 *    три набора расширений, в двух копиях — пропуск `node_modules`/`.next`.
 *
 * **Что стало.** Область считается по **графу импортов** от настоящих серверных
 * корней, с остановкой на клиентской границе `'use client'`; обход дерева и
 * сами проверки правил живут в общих модулях.
 *
 * **Приёмка — красный на откаченной правке:** откат `serverScope.ts` к
 * эвристике по каталогам краснит «область — весь серверный код» (Next-серверные
 * компоненты и сторона Payload пропадают из области, и она перестаёт быть
 * надмножеством прежней); откат `sourceTree.ts` (возврат копий обхода) краснит
 * «обход объявлен в одном файле».
 */

/** Клиентский модуль — директива `'use client'` в начале файла. */
const CLIENT_DIRECTIVE = /^\s*(['"])use client\1\s*;?/m

describe('#1366 — область гарта = весь серверный код', () => {
  it('обход исходников что-то нашёл — иначе проверки ниже декоративны', () => {
    expect(srcFiles().length).toBeGreaterThan(100)
    expect(serverFiles.length).toBeGreaterThan(0)
  })

  it('область — по графу импортов: Next-серверные компоненты и сторона Payload в ней', () => {
    // Именно эти файлы прежняя область (каталоги + маркеры Next) не видела:
    // серверный компонент Next не обязан импортировать `next/headers`, а
    // сторона Payload вообще живёт вне `server/`.
    const mustBeInScope = [
      'app/(frontend)/page.tsx',
      'app/(frontend)/layout.tsx',
      'app/(frontend)/projects/[slug]/page.tsx',
      'app/(frontend)/projects/queries.ts',
      'app/(payload)/layout.tsx',
      'app/(payload)/api/[...slug]/route.ts',
      'payload.config.ts',
      'instrumentation.ts',
      'collections/Media.ts',
      'globals/VkAutoSyncSettings/config.ts',
      'hooks/revalidateRedirects.ts',
      'search/beforeSync.ts',
      'seo/jsonld.ts',
      'utilities/withRetry.ts',
      'utilities/slugParam.ts',
      'utilities/getURL.ts',
    ]
    for (const rel of mustBeInScope) {
      expect(serverFileRels, `файл вне области гарта: ${rel}`).toContain(rel)
    }
  })

  it('в области нет ни одного клиентского модуля — граница `use client` её не пропускает', () => {
    const clientModules = serverFiles.filter((file) => CLIENT_DIRECTIVE.test(codeOf(file)))
    expect(clientModules.map(relative)).toEqual([])
  })

  it('клиентские модули в общих папках остались ВНЕ области — их тянут только клиентские компоненты', () => {
    // Эти четыре файла **не** помечены `'use client'` (директивы в них нет),
    // но исполняются они в браузере: их импортируют только клиентские
    // компоненты. Значит граница определяется **достижимостью от серверного
    // корня**, а не наличием директивы.
    const mustBeOutOfScope = [
      'utilities/me.ts',
      'utilities/saveViaApi.ts',
      'utilities/mediaUpload.ts',
      'components/Lenta/ugcClient.ts',
    ]
    for (const rel of mustBeOutOfScope) {
      expect(serverFileRels, `клиентский модуль попал в область гарта: ${rel}`).not.toContain(rel)
    }
  })

  it('область — строгое надмножество прежней: расширение не отняло у гартов их зубы', () => {
    const legacyRels = new Set(legacyServerFiles.map(relative))
    const missing = [...legacyRels].filter((rel) => !serverFileRels.includes(rel))
    expect(missing).toEqual([])
    // И новая область **больше** прежней — иначе «расширение» ничего не дало.
    expect(serverFiles.length).toBeGreaterThan(legacyServerFiles.length)
  })

  it('область — существенная часть проекта, но не весь проект', () => {
    // Числа — «якоря» измерения: 106 из 426 было до правки, ~291 после.
    // Если область схлопнулась (гарт ослеп) или стала «всё подряд» (гарт
    // начал ловить клиентский код) — это тоже поломка.
    expect(serverFiles.length).toBeGreaterThan(200)
    expect(serverFiles.length).toBeLessThan(srcFiles().length)
  })

  it('в расширенной области нет обращения к внешнему сервису без предела ожидания', () => {
    expect(
      findUnboundedFetchOffenders(serverFiles, 'server/http/fetchWithResponseTimeout.ts'),
    ).toEqual([])
  })

  it('в расширенной области нет выброшенного ответа без освобождения тела', () => {
    expect(findDiscardedResponseOffenders(serverFiles)).toEqual([])
  })
})

describe('#1366 — обход дерева исходников и правила проверки — по одному месту', () => {
  it('обход дерева исходников объявлен ровно в одном файле тестов', () => {
    // Раньше таких объявлений было 16 (в `helpers/serverScope.ts` и ещё в
    // пятнадцати тестовых файлах, один — под именем `filesUnder`) — и копии
    // уже разошлись сигнатурой и наборами расширений.
    //
    // **Маркер копии — не имя функции, а признак:** свой обход дерева читает
    // каталог и спрашивает «это каталог?». Файл, где есть оба вызова, обходит
    // дерево сам — значит, копия вернулась.
    //
    // Строки собираются из кусков **намеренно**: иначе этот файл опознавал бы
    // сам себя (в коде проверки лежали бы оба имени) и был бы «нарушителем»
    // собственного правила.
    const readsDirectory = ['readdir', 'Sync'].join('')
    const asksDirectory = ['stat', 'Sync'].join('')

    const offenders = testFiles
      .filter((file) => {
        const code = codeOf(file)
        return code.includes(readsDirectory) && code.includes(asksDirectory)
      })
      .map(testRelative)
    expect(offenders).toEqual(['tests/int/helpers/sourceTree.ts'])
  })

  it('каждая проверка правила объявлена ровно в одном файле тестов', () => {
    const declarations = ['findDiscardedResponseOffenders', 'findUnboundedFetchOffenders']
    for (const name of declarations) {
      const offenders = testFiles
        .filter((file) =>
          new RegExp(`(?:export\\s+)?const\\s+${name}\\b`).test(codeOf(file)),
        )
        .map(testRelative)
      expect(offenders, `правило объявлено в нескольких местах: ${name}`).toEqual([
        'tests/int/helpers/serverRules.ts',
      ])
    }
  })
})
