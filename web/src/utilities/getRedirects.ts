import configPromise from '@payload-config'
import { getPayload } from 'payload'
import { unstable_cache } from 'next/cache'

import { REDIRECTS_CACHE_TAG } from './cacheTags'

export async function getRedirects(depth = 1) {
  const payload = await getPayload({ config: configPromise })

  const { docs: redirects } = await payload.find({
    collection: 'redirects',
    depth,
    limit: 0,
    pagination: false,
  })

  return redirects
}

/**
 * Версия ключа кэша списка редиректов.
 *
 * **Зачем.** Запись `unstable_cache` живёт **на диске** (`.next/cache`) и
 * переживает рестарт — то есть переживает и деплой (см. `AGENTS.md` → «кеш
 * глобалов не переживает рестарт» — это про `unstable_cache`, и там же сказано,
 * что на диске он переживает `systemctl restart`). Значит правка, меняющая смысл
 * записи, обязана менять и её **ключ**: иначе старая запись, посчитанная по
 * старым правилам, продолжит отдаваться и после деплоя.
 *
 * Здесь ровно тот случай: запись раньше хранила **снимок цели** (заполненная
 * связь) и не сбрасывалась по её изменению. `v2` — одноразовый сброс этой
 * старой записи на проде; дальше ключ не меняется.
 */
const REDIRECTS_CACHE_KEY_VERSION = 'v2'

/**
 * Страховка по времени: список редиректов не живёт в кэше дольше часа, даже
 * если тег почему-то не сбросят.
 *
 * **Зачем.** Кэш без `revalidate` живёт до инвалидации по тегу (в Next 16 —
 * год). Это ровно тот класс, который чинится в этом прогоне: «кэш, который живёт,
 * пока кто-то не вспомнит сбросить тег». Срок по времени делает кэш
 * самовосстанавливающимся: ошибка в инвалидации стоит часа устаревшего адреса,
 * а не года. Список маленький, перечитывается не чаще раза в час — цена
 * пренебрежима.
 */
const REDIRECTS_CACHE_REVALIDATE_SEC = 3600

/**
 * Returns a unstable_cache function mapped with the cache tag for 'redirects'.
 *
 * Cache all redirects together to avoid multiple fetches.
 *
 * **Кэш без `revalidate` живёт до инвалидации по тегу**, а тег сбрасывают три
 * места: хук самой коллекции редиректов (`hooks/revalidateRedirects.ts` — и на
 * изменение, и на удаление), **общее ядро хуков** при изменении цели редиректа
 * (список хранит заполненную связь, то есть снимок slug'а цели) и — как
 * страховка — срок по времени.
 */
export const getCachedRedirects = () =>
  unstable_cache(async () => getRedirects(), [REDIRECTS_CACHE_TAG, REDIRECTS_CACHE_KEY_VERSION], {
    tags: [REDIRECTS_CACHE_TAG],
    revalidate: REDIRECTS_CACHE_REVALIDATE_SEC,
  })
