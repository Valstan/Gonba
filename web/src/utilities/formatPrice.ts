/**
 * Единое представление цены на сайте.
 *
 * **Почему модуль.** До 02.12 цена рисовалась в проекте девятью разными
 * способами, и это были не «стилевые варианты», а расхождения по данным:
 *
 * | Место | Как было |
 * |---|---|
 * | `components/Lavka/{Product,Service}Card` | `1 800 ₽` (разделители + знак) |
 * | `app/(frontend)/shop/page.tsx` | `1800 RUB` (код валюты, без разделителей) |
 * | `app/(frontend)/shop/[slug]/page.tsx` | `1800 ₽` / `1800 USD` |
 * | `app/(frontend)/services/page.tsx`, `services/[slug]/page.tsx` | `от 1800 ₽` / `от 1800 USD` |
 * | `app/(frontend)/sections/[slug]/SectionDetailPage.tsx` | `1800 RUB` / `1800 USD` |
 * | `app/(frontend)/projects/[slug]/shop/page.tsx` | `1800 RUB` — **без проверки наличия** |
 * | `app/(frontend)/projects/[slug]/services/page.tsx` | `Цена: 1800 RUB` — проверка на `undefined`, не на `null` |
 *
 * То есть одна и та же цена на одном сайте показывалась тремя разными способами
 * (`1 800 ₽` / `1800 ₽` / `1800 RUB`), а в двух местах товар **без цены**
 * печатал на странице «null RUB» — потому что `price` там `null`, а проверка
 * стояла на `!= null`/`undefined` не всюду.
 *
 * Теперь формат один: число с разделителями (`ru-RU`) + знак валюты. Код
 * валюты (RUB/USD/EUR) закрытым списком полей коллекций, но на всякий случай
 * неизвестный код показывается как есть — молча превращать `EUR` в `₽` нельзя.
 *
 * Словесные части («от », «Цена по запросу», «Цена:») остались на местах:
 * это текст страницы, а не формат цены.
 */

/** Знаки валют по коду. */
const CURRENCY_SYMBOLS: Record<string, string> = {
  RUB: '₽',
  USD: '$',
  EUR: '€',
}

/**
 * Знак валюты по её коду.
 *
 * Пустой код = `RUB` (такой дефолт стоит в коллекциях `products`/`services`).
 * Неизвестный код возвращается как есть — выдумывать символ нельзя.
 */
export const currencySymbol = (currency?: string | null): string => {
  const code = (currency || 'RUB').toUpperCase()
  return CURRENCY_SYMBOLS[code] ?? code
}

/**
 * Цена одной строкой: `1 800 ₽`.
 *
 * Возвращает `null`, если цены нет (нет значения, или оно не число — включая
 * `NaN`, который иначе напечатался бы как «NaN ₽»). Вызывающий решает, что
 * показать вместо цены: ничего, «Цена по запросу» и т.п.
 */
export const formatPrice = (price?: number | null, currency?: string | null): string | null => {
  if (price == null || !Number.isFinite(price)) return null
  return `${price.toLocaleString('ru-RU')} ${currencySymbol(currency)}`
}
