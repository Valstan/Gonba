import { describe, expect, it } from 'vitest'

import { buildGalleryWithPhotos, type ProjectGalleryRow } from '@/server/integrations/vk-gallery'
import { codeOf, relative, srcFiles } from './helpers/sourceTree'

/**
 * Промт КАРМАНА #1387 — «безопасное обслуживание». Три контура:
 * потеря данных в галерее проекта, копии правила подписи и копии пути раздачи
 * медиа.
 *
 * **1. Настоящий дефект: подписи фото исчезали при автоимпорте VK.**
 * `addPhotosToProjectGallery` пересобирала массив галереи как
 * `current.map((g) => ({ image: … }))` — то есть каждая существующая строка
 * приходила в обновлении **только с картинкой**. `payload.update` с массивом
 * заменяет массив целиком, поэтому подпись (`caption`), которую оператор пишет
 * руками в админке и прямо на сайте, **стиралась** — тихо, при каждом
 * автоимпорте поста VK с фотографиями.
 *
 * **2. Дубли: правило «подпись проекта» было написано пятью копиями.**
 * `shortLabel` (короткая подпись, дефолт Payload — «Проект») или `title`, если
 * подпись дефолтная. Копии стояли в `PlateCard.tsx`, `EthnoGroupCards.tsx`,
 * `ProjectSwitcher.client.tsx`, `app/api/home-carousel/route.ts` и
 * `projects/[slug]/feed/page.tsx`. Теперь правило одно —
 * `web/src/utilities/projectLabel.ts`.
 *
 * **3. Дубли: канонический путь раздачи медиа был написан руками ещё в двух
 * местах** (`components/ProjectWorld/projectImage.ts`,
 * `components/ProjectWorld/theme.ts`), хотя правило уже живёт в
 * `web/src/utilities/mediaPath.ts` (`mediaProxyUrl`).
 *
 * **Маркеры копий — не имена функций, а признаки:**
 *  - подпись проекта — файл, который **знает поле** `shortLabel` **и** знает его
 *    заглушку `'Проект'`: иначе как он отличил бы «подпись дефолтная» от
 *    «подпись задана»? Такой файл — либо производитель дефолта, либо место,
 *    где живёт правило;
 *  - путь раздачи медиа — литерал `/api/media/file/`: он может жить только в
 *    модуле, который этот путь **собирает**.
 *
 * Оба маркера ищутся по **коду** (комментарии сняты) — иначе гарт ловил бы
 * сам себя: в докстрингах эти строки объясняются.
 */

/**
 * Файлы проекта, в **коде** которых встречается литерал.
 *
 * **Почему считаем на импорте модуля, а не внутри теста.** Обход дерева
 * исходников на Windows дорог (`statSync` — узкое место; замер 05.12 в прогоне
 * #1366: прямой перенос обхода в общий модуль поднял полный прогон инт-тестов
 * с 39 с до 57 с, и два теста на границе таймаута стали красными). Поэтому
 * список файлов и «код без комментариев» считаются **один раз на процесс** —
 * на импорте модуля, то есть **вне бюджета таймаута теста**.
 *
 * Это ровно тот приём, что уже применён в `tests/int/helpers/serverScope.ts`:
 * там карта файлов и граф импортов считаются на импорте модуля.
 */
const ALL_SRC_FILES = srcFiles()

/** Файлы проекта, в **коде** которых встречается литерал. */
const filesWithLiteral = (literal: string): string[] =>
  ALL_SRC_FILES.filter((file) => codeOf(file).includes(literal)).map(relative).sort()

/**
 * Файлы, которые знают **и поле** `shortLabel`, **и его заглушку** `'Проект'`.
 *
 * Такой файл — либо производитель дефолта (коллекция), либо место, где живёт
 * правило «подпись проекта». Больше быть некому: правило без знания заглушки
 * не отличит «подпись дефолтная» от «подпись задана».
 *
 * Считается **на импорте** — обход дерева на Windows дорог (см. выше).
 */
const FILES_KNOWING_SHORT_LABEL_AND_PLACEHOLDER = ALL_SRC_FILES.filter((file) => {
  const code = codeOf(file)
  return code.includes('shortLabel') && code.includes("'Проект'")
})
  .map(relative)
  .sort()

describe('#1387 — галерея проекта: подписи фото не теряются', () => {
  it('существующие строки галереи переносятся целиком — вместе с подписью', () => {
    // Раньше здесь было `current.map((g) => ({ image: … }))` — и подпись
    // исчезала. Именно на этом тесте гарт краснеет при откате правки.
    const current: ProjectGalleryRow[] = [
      { id: 11, image: 101, caption: 'Открытие сезона' },
      { id: 12, image: 102, caption: 'Ярмарка' },
    ]

    const { gallery, added } = buildGalleryWithPhotos(current, [201])

    expect(added).toEqual([201])
    expect(gallery).toHaveLength(3)
    expect(gallery[0]).toEqual({ id: 11, image: 101, caption: 'Открытие сезона' })
    expect(gallery[1]).toEqual({ id: 12, image: 102, caption: 'Ярмарка' })
    expect(gallery[2]).toEqual({ image: 201 })
  })

  it('подпись, которой нет, остаётся «нет» — а не превращается в пустую строку', () => {
    const current: ProjectGalleryRow[] = [{ id: 11, image: 101, caption: null }]

    const { gallery } = buildGalleryWithPhotos(current, [201])

    expect(gallery[0]).toEqual({ id: 11, image: 101, caption: null })
  })

  it('порядок прежних фото не меняется, новые идут в конец', () => {
    const current: ProjectGalleryRow[] = [
      { id: 11, image: 101, caption: 'A' },
      { id: 12, image: 102, caption: 'B' },
    ]

    const { gallery } = buildGalleryWithPhotos(current, [201, 202])

    expect(gallery.map((row) => row.image)).toEqual([101, 102, 201, 202])
  })

  it('дубли не добавляются: уже имеющийся media-id не попадает в список новых', () => {
    const current: ProjectGalleryRow[] = [{ id: 11, image: 101, caption: 'A' }]

    const { gallery, added } = buildGalleryWithPhotos(current, [101, 202])

    expect(added).toEqual([202])
    expect(gallery).toHaveLength(2)
    expect(gallery[0]).toEqual({ id: 11, image: 101, caption: 'A' })
  })

  it('если новых фото нет — галерея не трогается вовсе', () => {
    const current: ProjectGalleryRow[] = [{ id: 11, image: 101, caption: 'A' }]

    const { gallery, added } = buildGalleryWithPhotos(current, [101])

    expect(added).toEqual([])
    expect(gallery).toBe(current)
  })

  it('media-связь в объектной форме приводится к id, но подпись при этом не теряется', () => {
    const current: ProjectGalleryRow[] = [
      { id: 11, image: { id: 101 }, caption: 'A' },
    ]

    const { gallery } = buildGalleryWithPhotos(current, [201])

    expect(gallery[0]).toEqual({ id: 11, image: 101, caption: 'A' })
  })
})

describe('#1387 — правило «подпись проекта» объявлено в одном месте', () => {
  it('заглушка «Проект» живёт только там, где её кладут в базу и где её читают', () => {
    // **Маркер копии — признак, а не имя функции:** файл, который **знает поле**
    // `shortLabel` **и** знает его заглушку `'Проект'`. Такой файл — либо
    // производитель дефолта, либо место, где живёт правило «подпись = shortLabel
    // или title». Больше быть некому: правило без знания заглушки не
    // отличит «подпись дефолтная» от «подпись задана».
    //
    // Почему не «просто литерал `'Проект'`»: он встречается ещё в миграции
    // (`ALTER TABLE … SET DEFAULT 'Проект'` — это тоже производитель дефолта)
    // и в подписи коллекции в `server/media-usage/sources.ts` («Проект» как
    // слово «проект», а не как заглушка) — то есть это **разные** вещи, и
    // маркер по одному слову их смешивал бы.
    expect(FILES_KNOWING_SHORT_LABEL_AND_PLACEHOLDER).toEqual([
      'collections/Projects/index.ts',
      'utilities/projectLabel.ts',
    ])
  }, 30_000)

  it('общее правило действительно на месте и ведёт себя как прежние копии', async () => {
    const { projectLabel, DEFAULT_PROJECT_SHORT_LABEL } = await import('@/utilities/projectLabel')

    expect(DEFAULT_PROJECT_SHORT_LABEL).toBe('Проект')
    // Своя подпись — показываем её.
    expect(projectLabel({ shortLabel: 'Гоньба', title: 'Гоньба — жемчужина Вятки' })).toBe('Гоньба')
    // Дефолтная — показываем полное название.
    expect(projectLabel({ shortLabel: 'Проект', title: 'Гоньба — жемчужина Вятки' })).toBe(
      'Гоньба — жемчужина Вятки',
    )
    // Пустой shortLabel — тоже полное название.
    expect(projectLabel({ shortLabel: '', title: 'Гоньба — жемчужина Вятки' })).toBe(
      'Гоньба — жемчужина Вятки',
    )
    expect(projectLabel({ shortLabel: null, title: 'Гоньба — жемчужина Вятки' })).toBe(
      'Гоньба — жемчужина Вятки',
    )
    expect(projectLabel({ title: 'Гоньба — жемчужина Вятки' })).toBe('Гоньба — жемчужина Вятки')
  })
})

describe('#1387 — канонический путь раздачи медиа написан в одном месте', () => {
  it('строка `/api/media/file/` встречается только в модуле, который её собирает', () => {
    // Раньше путь был написан руками ещё и в `components/ProjectWorld/`
    // (`projectImage.ts`, `theme.ts`) — то есть правило раздачи жило в трёх
    // местах, и смена пути раздачи уехала бы мимо двух карт.
    expect(filesWithLiteral('/api/media/file/')).toEqual(['utilities/mediaPath.ts'])
  }, 30_000)

  it('общий помощник собирает прежний путь — байт в байт', async () => {
    const { mediaProxyUrl } = await import('@/utilities/mediaPath')

    expect(mediaProxyUrl(699)).toBe('/api/media/file/699')
    expect(mediaProxyUrl(363)).toBe('/api/media/file/363')
  })
})
