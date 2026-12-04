import { NextResponse } from 'next/server'

import { releaseResponseBody } from '@/server/http/releaseResponseBody'
import { readYmCounterId } from '@/utilities/analytics'

/**
 * Прокси видимого информера Яндекс.Метрики (D-017: цифра посещаемости в подвале).
 *
 * Почему прокси, а не прямой `<img src="https://informer.yandex.ru/...">`:
 *  - **G80**: рунет-антибаннеры режут counter-домены — именно так у нас не отрисовывался
 *    бейдж LiveInternet. Со своего origin картинка доезжает всем.
 *  - **приватность**: у посетителя ноль запросов к третьей стороне, поэтому информер
 *    показывается всегда — он не зависит от consent-баннера (тот гейтит сам счётчик).
 *  - **URL постоянный** → его можно запечь в статический пререндер подвала, а номер
 *    счётчика при этом резолвится из env бокса на каждый запрос (как /api/analytics-config,
 *    см. его шапку про NEXT_PUBLIC и CI-сборку).
 *
 * Не настроен `YM_COUNTER_ID` (или Метрика недоступна) → отдаём прозрачный 1×1:
 * подвал не «ломается» битой картинкой, CSS сам схлопнет пустой блок.
 */
export const dynamic = 'force-dynamic'

/** 88×31, тип «расширенный»: просмотры, визиты и уникальные посетители за сегодня. */
const INFORMER_VARIANT = '3_1_FFFFFFFF_EFEFEFFF_0_pageviews'

const TTL_MS = 5 * 60 * 1000

const TRANSPARENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/** Кэш на процесс: бейдж меняется медленно, дёргать Яндекс на каждый показ подвала незачем. */
let cached: { at: number; body: Buffer; contentType: string } | null = null

const png = (body: Buffer, contentType: string, maxAge: number) =>
  new NextResponse(new Uint8Array(body), {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': `public, max-age=${maxAge}`,
    },
  })

export async function GET(): Promise<NextResponse> {
  const counterId = readYmCounterId()
  if (!counterId) return png(TRANSPARENT_PNG, 'image/png', 60)

  if (cached && Date.now() - cached.at < TTL_MS) {
    return png(cached.body, cached.contentType, 300)
  }

  try {
    const upstream = await fetch(
      `https://informer.yandex.ru/informer/${counterId}/${INFORMER_VARIANT}`,
      { cache: 'no-store', signal: AbortSignal.timeout(5000) },
    )
    if (!upstream.ok) {
      // Ответ, который мы выбрасываем, — освобождаем: непрочитанное тело держит
      // сокет занятым (см. `server/http/releaseResponseBody.ts`). Информер дёргается
      // на каждой странице, то есть отказ Метрики повторялся бы постоянно.
      await releaseResponseBody(upstream)
      return png(TRANSPARENT_PNG, 'image/png', 60)
    }

    const body = Buffer.from(await upstream.arrayBuffer())
    const contentType = upstream.headers.get('content-type') || 'image/png'
    cached = { at: Date.now(), body, contentType }
    return png(body, contentType, 300)
  } catch {
    // Информер — украшение, а не функциональность: молча отдаём пустую картинку.
    return png(TRANSPARENT_PNG, 'image/png', 60)
  }
}
