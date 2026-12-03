import { expect, test, type Page } from '@playwright/test'

/**
 * Живая проверка формы загрузки «Народной ленты» — **переведена из «шага
 * владельца» в машинный гейт**.
 *
 * **Почему это отдельный файл, а не ещё один тест в `frontend.e2e.spec.ts`.**
 * Проверка касается клиентского контура (очередь файлов в форме), а не серверных
 * страниц: свой браузерный контекст со своими флагами Chromium (фейковая
 * камера) и своя фикстура. Смешивать с дымовыми проверками страниц не надо —
 * иначе «дым» перестанет быть дымом.
 *
 * **Что проверяется (три сценария из handoff, п.20).**
 *
 *   1. **Переполнение очереди.** Выбрано 21 файл при лимите 20 → в очередь
 *      попадают ровно 20, лишние **не** создают preview-URL, и пользователь
 *      **видит** сообщение «Слишком много файлов» (а не тишину).
 *   2. **Гонка двух добавлений** (камера + галерея одновременно). Предел не
 *      превышается, и — главное — отклонённые файлы **не оставляют object-URL**
 *      в памяти: «живых» blob-URL столько же, сколько файлов в очереди.
 *   3. **Уход со страницы с открытой формой.** Размонтирование компонента
 *      **отзывает** object-URL очереди: «живых» blob-URL не остаётся.
 *   4. **Закрытие формы во время записи с камеры.** Асинхронный результат
 *      съёмки **не** попадает в очередь уже закрытой формы («призрак»).
 *
 * **Почему это важно именно как гейт.** До промта КАРМАНА #1028 эти сценарии
 * нельзя было проверить ничем: обвязки для React-компонентов в проекте нет
 * (`@testing-library/*` нет), а правило очереди жило внутри апдейтера
 * состояния — React вызывает его при рендере, «глазами теста» его не проверить.
 * Правило вынесли в чистый модуль `components/Lenta/pickQueue.ts` и покрыли
 * юнит-тестами, но **поведение формы целиком** осталось непроверенным — и
 * оставалось бы «шагом владельца» вечно. Playwright с Chromium закрывает этот
 * пробел: живой браузер, настоящий DOM, настоящий `URL.createObjectURL`.
 *
 * **Камера — фейковая, и это осознанно.** Chromium умеет отдавать синтетический
 * видеопоток (`--use-fake-device-for-media-stream`) и сам выдавать разрешение
 * (`--use-fake-ui-for-media-stream`). Настоящая камера в контейнере CI
 * недоступна, а сценарий «закрыть форму во время записи» без видеопотока не
 * проверяется вовсе. Фейковый поток проходит тот же код, что и живой:
 * `getUserMedia` → `MediaRecorder` → `rec.onstop`.
 */

test.describe('Народная лента — форма загрузки', () => {
  test.setTimeout(60000)

  /**
   * Настоящий PNG (1×1) — валидный, чтобы `loadImage` декодировал его, а не
   * падал: иначе проверка мерила бы не тот путь.
   */
  const PNG_1X1 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  const pickFiles = (count: number, offset = 0) =>
    Array.from({ length: count }, (_, i) => ({
      name: `pick-${offset + i}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(PNG_1X1, 'base64'),
    }))

  /**
   * Считаем «живые» blob-URL: созданные и ещё не отозванные.
   *
   * **Почему именно так, а не «посчитали create и revoke».** Подготовка фото
   * сама создаёт и отзывает object-URL (`loadImage` в `ugcClient.ts`) — эти
   * пары сбалансированы и к очереди отношения не имеют. Множество «создано, но
   * не отозвано» отделяет preview-URL очереди от служебных: отзываются именно
   * они.
   */
  const trackBlobUrls = async (page: Page) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __liveBlobUrls?: Set<string> }
      w.__liveBlobUrls = new Set<string>()
      const create = URL.createObjectURL.bind(URL)
      const revoke = URL.revokeObjectURL.bind(URL)
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        const url = create(obj)
        w.__liveBlobUrls?.add(url)
        return url
      }
      URL.revokeObjectURL = (url: string) => {
        w.__liveBlobUrls?.delete(url)
        return revoke(url)
      }
    })
  }

  const liveBlobUrlCount = (page: Page) =>
    page.evaluate(() => {
      const w = window as unknown as { __liveBlobUrls?: Set<string> }
      return w.__liveBlobUrls?.size ?? -1
    })

  /** Метка на `window`: доказывает, что документ НЕ перезагружался. */
  const markDocument = (page: Page) =>
    page.evaluate(() => {
      ;(window as unknown as { __docMarker?: string }).__docMarker = 'alive'
    })

  const documentSurvived = (page: Page) =>
    page.evaluate(() => (window as unknown as { __docMarker?: string }).__docMarker === 'alive')

  const openUploadForm = async (page: Page) => {
    await page.goto('/lenta')
    await page.getByRole('button', { name: /Добавить фото или видео/i }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
  }

  test('переполнение очереди: 21 файл → 20 в очереди, лишний не создаёт URL, сообщение видно', async ({
    page,
  }) => {
    await trackBlobUrls(page)
    await openUploadForm(page)

    await page.getByLabel('Выбрать файлы').setInputFiles(pickFiles(21))

    // В очередь попали ровно 20 — лимит соблюдён.
    await expect(page.locator('.lenta-upload-count')).toHaveText('20 / 20', { timeout: 20000 })
    await expect(page.locator('.lenta-upload-grid li')).toHaveCount(20)

    // Лишний файл НЕ создал preview-URL: живых blob-URL ровно 20 (по одному на
    // файл очереди) — ни одного «лишнего».
    expect(await liveBlobUrlCount(page)).toBe(20)

    // И пользователь **видит**, что файлов слишком много (раньше файл выбрасывался
    // молча, а счётчик ошибки ставился по снимку рендера).
    //
    // Локатор — по классу, а не по роли: у `role="alert"` есть ещё и
    // `__next-route-announcer__` от Next.js, и строгий режим Playwright спотыкается
    // о два совпадения.
    await expect(page.locator('.lenta-upload-error')).toHaveText(/Слишком много файлов/i)
  })

  test('гонка двух добавлений: предел держится, отклонённые файлы не текут URL', async ({ page }) => {
    await trackBlobUrls(page)
    await openUploadForm(page)

    // Два добавления **в одном кадре** — воспроизведение гонки «камера + галерея».
    //
    // Оба `change` события диспатчатся синхронно, до того как React успеет
    // перерисовать состояние. Значит оба обработчика читают **один и тот же**
    // снимок очереди — ровно та ситуация, в которой прежний код считал «место»
    // дважды и превышал лимит.
    await page.evaluate(
      ({ b64, count }) => {
        const binary = atob(b64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        const input = document.querySelector('input[type=file]') as HTMLInputElement | null
        if (!input) throw new Error('нет поля выбора файла')
        const fire = (offset: number) => {
          const dt = new DataTransfer()
          for (let i = 0; i < count; i++) {
            dt.items.add(new File([bytes], `race-${offset + i}.png`, { type: 'image/png' }))
          }
          input.files = dt.files
          input.dispatchEvent(new Event('change', { bubbles: true }))
        }
        fire(0)
        fire(count)
      },
      { b64: PNG_1X1, count: 15 },
    )

    // Предел держится: 30 файлов предложено при лимите 20 → в очереди ровно 20.
    await expect(page.locator('.lenta-upload-count')).toHaveText('20 / 20', { timeout: 20000 })
    await expect(page.locator('.lenta-upload-grid li')).toHaveCount(20)

    // И пользователь **видит**, что часть файлов не влезла. Прежний код в этой
    // ситуации молчал: каждое из двух добавлений считало «место» по своему
    // снимку (15 ≤ 20 — «всё влезает»), а отбрасывал файлы уже после создания
    // preview-URL, и никто об этом не говорил.
    await expect(page.locator('.lenta-upload-error')).toHaveText(/Слишком много файлов/i)

    // **Главное.** Отклонённые файлы не должны оставлять object-URL: живых
    // blob-URL ровно столько же, сколько файлов в очереди. Прежний код создавал
    // preview-URL **до** проверки вместимости и молча выбрасывал файл — URL
    // оставался жить до закрытия вкладки, то есть «живых» URL было больше,
    // чем файлов в очереди.
    //
    // Ждём равенства, а не мгновенного замера: object-URL, который создаёт
    // `loadImage` для декодирования картинки, отзывается **после** загрузки
    // изображения, поэтому счётчик сходится не сразу. С утечкой равенства не
    // наступит никогда — гонка отловлена.
    await expect
      .poll(async () => ({ live: await liveBlobUrlCount(page), queued: 20 }), { timeout: 15000 })
      .toEqual({ live: 20, queued: 20 })
  })

  test('уход со страницы с открытой формой отзывает preview-URL очереди', async ({ page }) => {
    await trackBlobUrls(page)
    await openUploadForm(page)

    await page.getByLabel('Выбрать файлы').setInputFiles(pickFiles(3))
    await expect(page.locator('.lenta-upload-count')).toHaveText('3 / 20', { timeout: 20000 })
    expect(await liveBlobUrlCount(page)).toBe(3)

    await markDocument(page)

    // Клиентская навигация (не перезагрузка!): размонтирование компонента должно
    // отозвать object-URL очереди. При перезагрузке страницы blob-URL умирает
    // вместе с документом и ничего не проверяет, поэтому уходим по ссылке
    // «Главная» из хлебных крошек — это soft-navigation Next.js.
    //
    // Кликаем через `evaluate`, а не `click()`: поверх формы лежит оверлей
    // модалки, и обычный клик перехватывается оверлеем («intercepts pointer
    // events») — ссылка под ним недоступна. Программный клик по самой ссылке
    // вызывает обработчик Next.js Link и уводит нас soft-навигацией.
    await page.evaluate(() => {
      const link = document.querySelector('nav a[href="/"]') as HTMLAnchorElement | null
      link?.click()
    })
    await expect(page).toHaveURL(/\/$/)

    // Документ не перезагрузился — иначе проверка была бы пустой (blob-URL
    // умер бы вместе со старым документом, ничего не доказывая).
    expect(await documentSurvived(page)).toBe(true)

    expect(await liveBlobUrlCount(page)).toBe(0)
  })

  test('закрытие формы во время записи с камеры не кладёт «призрак» в очередь', async ({ page }) => {
    /**
     * Камеру подменяем **стабильным** потоком с canvas, а не фейковым устройством
     * Chromium.
     *
     * **Почему не `--use-fake-device-for-media-stream`.** С фейковым устройством
     * сценарий нестабилен: при переключении «Фото» → «Видео» компонент
     * перезапрашивает поток, и устройство Chromium отдаёт второй запрос
     * не всегда (то «Начать запись» так и осталась неактивной). Нестабильный
     * гейт хуже отсутствующего — он учит «чинить» зелёное.
     *
     * **Почему подмена не обесценивает проверку.** Проверяется не камера, а
     * ЖИЗНЕННЫЙ ЦИКЛ компонента: `getUserMedia` → `MediaRecorder` → `rec.onstop`
     * после размонтирования. Поток с canvas — настоящий `MediaStream` с
     * настоящими треками: его можно остановить, из него можно писать
     * `MediaRecorder`, и он гаснет ровно так же, как живой.
     */
    await page.addInitScript(() => {
      const makeStream = () => {
        const canvas = document.createElement('canvas')
        canvas.width = 320
        canvas.height = 240
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('нет 2d-контекста')
        // Рисуем кадры: без них `captureStream` не отдаёт ни одного фрейма, и
        // `MediaRecorder` не получает данных.
        let frame = 0
        const timer = window.setInterval(() => {
          frame += 1
          ctx.fillStyle = frame % 2 === 0 ? '#123' : '#456'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
        }, 50)
        const stream = canvas.captureStream(20)
        // Поток живёт, пока жив таймер: гасим его вместе с потоком.
        const stop = stream.getTracks()[0]?.stop.bind(stream.getTracks()[0])
        if (stop) {
          stream.getTracks()[0].stop = () => {
            window.clearInterval(timer)
            stop()
          }
        }
        return stream
      }
      const devices = navigator.mediaDevices
      if (devices) {
        devices.getUserMedia = async () => makeStream()
      }
    })

    await openUploadForm(page)

    await page.getByRole('button', { name: /Снять камерой/i }).click()
    // Живой поток: снимок/запись доступны только когда статус 'live'.
    await expect(page.getByRole('button', { name: 'Сделать снимок' })).toBeEnabled({ timeout: 20000 })

    await page.getByRole('button', { name: 'Видео', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Начать запись' })).toBeEnabled({ timeout: 20000 })
    await page.getByRole('button', { name: 'Начать запись' }).click()
    await expect(page.locator('.lenta-cam-timer')).toBeVisible({ timeout: 20000 })

    // Закрываем форму **во время записи**: размонтирование камеры гасит поток,
    // `rec.onstop` срабатывает после закрытия.
    await page.getByRole('button', { name: 'Закрыть' }).click()
    await expect(page.getByRole('dialog')).toBeHidden()

    // Даём асинхронному `onstop` время отработать — именно он раньше клал
    // «призрак» в очередь сброшенной формы.
    await page.waitForTimeout(1500)

    // Форма открывается заново — и очередь пуста: призрака в ней нет.
    await page.getByRole('button', { name: /Добавить фото или видео/i }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.locator('.lenta-upload-count')).toHaveCount(0)
    await expect(page.locator('.lenta-upload-grid li')).toHaveCount(0)
  })
})
