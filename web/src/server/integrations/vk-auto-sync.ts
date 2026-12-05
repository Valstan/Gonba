import crypto from 'crypto'

import type { Payload } from 'payload'
import type { Post, VkAutoSync } from '@/payload-types'

import { fetchWithResponseTimeout } from '@/server/http/fetchWithResponseTimeout'
import { releaseResponseBody } from '@/server/http/releaseResponseBody'
import { readNonNegativeIntEnv } from '@/utilities/env'

import { parseVkCommunityIdentifier } from './vk-auto-sync-resolve'
import { classifyVkPost } from './vk-classifier'
import { gatewayCall, isGatewayConfigured } from './vk-gateway'
import {
  vkPostSlug,
  vkStableSlug,
} from './vkSlug'
import {
  findPublishedVkPost,
  isUniqueViolation,
  type PublishedVkPost,
  vkPostLockKey,
  withVkPostLock,
} from './vkPublish'

/**
 * Задержка между запросами к VK API (мс)
 * VK limit: 3 запроса/сек для user tokens, 20 для service
 * Ставим 1000мс — безопасно, 1 запрос в секунду
 *
 * Через канон разбора чисел из env (`utilities/env.ts`). Раньше стояло
 * `Number(process.env.VK_IMPORT_DELAY_MS || 1000)`: мусор в переменной давал
 * `NaN`, а `setTimeout(fn, NaN)` срабатывает через 1 мс (замер:
 * `TimeoutNaNWarning`) — то есть пауза **исчезала**, и защита от лимита VK
 * молча снималась. Форма «неотрицательное целое»: `0` здесь — осмысленное
 * значение («без паузы», быстрый импорт), запрещать его нельзя.
 */
const VK_API_DELAY_MS = readNonNegativeIntEnv('VK_IMPORT_DELAY_MS', 1000)

/**
 * Предел ожидания ответа при скачивании фото VK-поста, мс.
 *
 * **Почему он вообще нужен.** Зависшее соединение держит HTTP-запрос открытым до
 * системных дефолтов Node (≈5 минут на заголовки), а фото одного поста
 * скачиваются **последовательно** — то есть три зависших фото это 15 минут, и
 * всё это время занят воркер Next (автосинк живёт внутри Next-сервера: таймер
 * `gonba-vk-sync.timer` дёргает `POST /api/vk-auto-sync/trigger` на
 * `127.0.0.1:3000`).
 *
 * **Почему это константа, а не переменная окружения.** Предел ожидания ответа —
 * внутреннее свойство клиента, а не операторская настройка: у клиента Диска своя
 * переменная (`YANDEX_DISK_DOWNLOAD_TIMEOUT_MS`) — но это **чужой** сервис с
 * **чужим** характером отказа. Новая переменная окружения — это новая публичная
 * поверхность (env, `.env.example`, документация, allowlist секретов), а
 * обслуживание её не требует. Предел достаточно велик, чтобы обычное фото с CDN
 * VK успело прийти, и достаточно мал, чтобы зависшее соединение не съедало
 * воркер.
 */
const VK_PHOTO_DOWNLOAD_TIMEOUT_MS = 15_000


type VkWallPost = {
  id: number
  date: number
  text: string
  owner_id: number
  from_id: number
  /** 'post' | 'copy' | 'reply' | 'postpone' | 'suggest' | 'post_ads' по схеме VK. */
  post_type?: string
  /**
   * Пометка «рекламная запись», которую ставит САМО сообщество. По схеме VK это
   * base_bool_int (0/1), но проверяем на истинность, а не `=== 1`: если шлюз
   * когда-нибудь пойдёт на другой версии API и поле приедет boolean — фильтр
   * обязан продолжить работать, а не молча пропустить рекламу.
   */
  marked_as_ads?: 0 | 1
  /** Непустой массив = это репост чужой записи, а не собственный текст сообщества. */
  copy_history?: unknown[]
  is_deleted?: boolean
  attachments?: Array<{
    type: string
    photo?: {
      sizes: Array<{ type: string; url: string; width: number; height: number }>
    }
  }>
}

type SyncStatus = 'success' | 'error' | 'no-new-posts' | 'skipped' | 'pending'

type SyncResult = {
  success: boolean
  message: string
  /**
   * Машиночитаемый исход прогона одного источника. Нужен для health-мониторинга
   * в syncAllVkSources: `success`/`no-new-posts` = источник реально опрошен и жив,
   * `error` = упал (часто — протухший VK-токен), `skipped` = не опрашивался
   * (отключён / не прошёл интервал), `pending` = нет groupId (ждёт токен).
   */
  status: SyncStatus
  postId?: number
  newPostId?: number
}

/**
 * Безопасная задержка между запросами
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Получает посты со стены VK с обработкой ошибок и retry.
 *
 * @param ownerId знаковый `owner_id` для wall.get: сообщество — отрицательный
 *   (`-groupId`), личная страница — положительный (`+userId`). Считается в
 *   syncVkSource из типа источника (parseVkCommunityIdentifier).
 */
async function fetchVkPosts(
  ownerId: number,
  count: number = 10,
): Promise<VkWallPost[]> {
  if (!isGatewayConfigured()) {
    throw new Error('SARAFAN_GATEWAY_KEY не задан: прямой доступ через VK_TOKEN_* запрещён')
  }

  const response = await gatewayCall<{ count: number; items: VkWallPost[] }>('wall.get', {
    owner_id: ownerId,
    count: Math.min(count, 10),
    filter: 'owner',
    extended: 0,
  })
  return response.items ?? []
}

/**
 * Убирает VK-разметку упоминаний из текста: `[club226176537|Название]`,
 * `[id123|Имя]`, `[public..|..]`, `[https://..|текст]` → остаётся только
 * человекочитаемая часть («Название»). Делает посты/заголовки опрятными.
 */
export function stripVkMarkup(text: string): string {
  if (!text) return text
  return text.replace(/\[[^\]|]+\|([^\]]+)\]/g, '$1')
}

/** URL поста VK по знаковому owner_id и id поста: vk.com/wall<owner>_<post>. */
export function vkPostUrl(ownerId: number, postId: number): string {
  return `https://vk.com/wall${ownerId}_${postId}`
}

/**
 * Идемпотентность VK-постов по СТАБИЛЬНОМУ ключу `vk-<groupId>-<postId>`, а не по
 * полному slug. Полный slug несёт text-suffix (`vk-123-41-privet`), который меняется
 * при правке текста / смене формата генерации → совпадение по полному slug пропускало
 * старый импорт и плодило дубль (как 19→25 мая). Якорный матч: slug РАВЕН stable либо
 * начинается со `stable + '-'` (разделитель суффикса). Хвостовой `-` обязателен —
 * иначе `vk-123-41` ложно совпал бы с `vk-123-417`. Чистая функция (юнит-тест без БД);
 * применяется поверх `like`-кандидатов (Payload `like` = contains, грубый отбор).
 *
 * Правило переехало в `server/integrations/vkSlug.ts` — там, где живут все правила
 * slug'ов VK-постов (и где теперь видно, что у ручной публикации из очереди было
 * своё, несовместимое семейство). Здесь оставлен реэкспорт, чтобы старый импорт
 * пути не сломался.
 */
export { matchesStableVkSlug } from './vkSlug'

export type VkPostRejection = { id: number; reason: string }

/** Что делать с записью, в которой нет пригодного текста. */
export type VkNoTextPolicy = 'manual' | 'source' | 'skip'

/** Правила редакции в том виде, в каком их потребляет синхронизация. */
export type VkEditorialSettings = {
  enabled: boolean
  rules: string
  noTextPolicy: VkNoTextPolicy
  minTextLength: number
}

export const VK_EDITORIAL_DEFAULTS: VkEditorialSettings = {
  enabled: true,
  rules: '',
  noTextPolicy: 'manual',
  minTextLength: 40,
}

/**
 * Есть ли в записи текст, по которому вообще можно что-то решить.
 *
 * Меряем ТЕЛО записи и без пробелов. Заголовок сюда не входит намеренно: у
 * VK-импорта он — обрезанное начало того же текста, и «заголовок + текст»
 * вдвое завышает длину короткой записи, из-за чего проверка «текста нет»
 * переставала срабатывать ровно на тех записях, ради которых заведена.
 */
export function hasUsableVkText(body: string, minTextLength: number): boolean {
  return (body || '').replace(/\s/g, '').length >= Math.max(0, minTextLength)
}

/**
 * Нормализует глобал правил к рабочему виду.
 *
 * Отсутствие глобала, пустой глобал и сбой чтения обязаны выглядеть одинаково —
 * как «правил нет», а не как ошибка: правила это улучшение разбора, и падать
 * из-за них синхронизация шести источников не должна.
 */
export function normalizeVkEditorial(doc: unknown): VkEditorialSettings {
  const d = (doc || {}) as Record<string, unknown>
  const policy = d.noTextPolicy
  const min = Number(d.minTextLength)
  return {
    enabled: d.enabled !== false,
    rules: typeof d.rules === 'string' ? d.rules.trim() : '',
    noTextPolicy:
      policy === 'source' || policy === 'skip' || policy === 'manual'
        ? policy
        : VK_EDITORIAL_DEFAULTS.noTextPolicy,
    minTextLength: Number.isFinite(min) && min >= 0 ? min : VK_EDITORIAL_DEFAULTS.minTextLength,
  }
}

/**
 * Сколько раз подряд пробуем импортировать один и тот же пост, прежде чем
 * перешагнуть его.
 *
 * Почему не 1 (двигать курсор на первой же ошибке): разовый сетевой сбой или
 * блип БД молча съел бы годный пост — на публичном сайте его бы просто не было,
 * и никто бы не узнал. Почему не «вечно»: см. `poisonedVkPostIds` — вечная
 * попытка запирает не пост, а весь источник.
 *
 * Сколько это по времени — зависит от РАСПИСАНИЯ, а не от самого числа, и это
 * связь, которую легко не заметить при следующей правке (pool #289: повторы и
 * период запуска надо пересчитывать вместе). При слотах 06/10/13/18/23 три
 * попытки покрывают 7–10 часов подряд — достаточно, чтобы пережить транзиентный
 * сбой, и достаточно мало, чтобы очередь не стояла сутками.
 *
 * Прежнее обоснование гласило «примерно сутки, потому что гард съедает каждый
 * второй прогон». Гард починен, прогоны больше не теряются — то есть число
 * осталось прежним, а его смысл изменился. Меняешь расписание — перечитай эту
 * оценку, она не самоочевидна из константы.
 */
export const VK_MAX_IMPORT_ATTEMPTS = 3

/** Причина пропуска, которую видно в журнале источника и в админке. */
export const VK_POISONED_POST_REASON = 'исчерпан лимит попыток импорта'

/** Запись журнала синхронизации в том минимуме, который нужен подсчёту попыток. */
type VkSyncLogEntry = {
  status?: string | null
  postId?: number | null
}

/**
 * Посты, которые пора перестать пробовать.
 *
 * **Мина, которую это закрывает.** `lastSyncedPostId` двигается только на путях
 * «пост создан» и «пост уже был». Любой бросок между выбором поста и созданием
 * записи (ValidationError на `payload.create`, отсутствующий проект источника,
 * сбой БД) уходит в catch, который пишет `lastError` и НЕ трогает курсор. А
 * выбор всегда берёт самый старый неимпортированный пост — то есть следующий
 * прогон возьмёт ТОТ ЖЕ пост, снова сходит в платный классификатор и снова
 * упадёт. Заперт при этом не один пост, а **весь источник**: всё, что новее,
 * стоит за ним в очереди навсегда.
 *
 * Счёт ведётся по журналу источника, а не по отдельному полю: `syncLog` уже
 * хранит `status` и `postId`, и это избавляет от миграции схемы на проде, где
 * `push`-миграций нет. Побочный эффект осознанный — журнал обрезается 50-ю
 * записями, поэтому память о падениях не вечная: вытеснится — попытки начнутся
 * заново. Для «ядовит навсегда» этого мало, для «не заперт навсегда» достаточно.
 */
export function poisonedVkPostIds(
  syncLog: VkSyncLogEntry[] | null | undefined,
  maxAttempts: number = VK_MAX_IMPORT_ATTEMPTS,
): Set<number> {
  const failures = new Map<number, number>()
  for (const entry of syncLog ?? []) {
    if (entry?.status !== 'error') continue
    const postId = entry.postId
    if (typeof postId !== 'number') continue
    failures.set(postId, (failures.get(postId) ?? 0) + 1)
  }

  const poisoned = new Set<number>()
  for (const [postId, count] of failures) {
    if (count >= maxAttempts) poisoned.add(postId)
  }
  return poisoned
}

export type VkPostSelection = {
  /** Первый годный пост, либо undefined. */
  post?: VkWallPost
  /**
   * Посты, отклонённые ПО СОДЕРЖАНИЮ. Сюда НЕ попадают рутинные пропуски
   * («уже импортирован», «пустой текст») — только то, о чём стоит сказать в
   * журнале, иначе отфильтрованная реклама неотличима от тишины в сообществе.
   */
  rejected: VkPostRejection[]
}

/**
 * Почему пост не годится для публикации на сайте. `null` = годится.
 *
 * Проверки идут от самых надёжных к менее надёжным:
 * `marked_as_ads` и `copy_history` прямо описаны в схеме VK, а `post_type`
 * сверяется только когда он реально пришёл — если шлюз ходит на версии API,
 * где поля нет, строгое `post_type !== 'post'` отбросило бы вообще всё и
 * остановило импорт молча, под видом «в сообществе тишина».
 */
export function vkPostRejectionReason(post: VkWallPost): string | null {
  if (post.marked_as_ads) return 'реклама, помеченная сообществом'
  if (Array.isArray(post.copy_history) && post.copy_history.length > 0) {
    // Репост опаснее рекламы: в тело, заголовок и SEO-описание попадёт ТОЛЬКО
    // текст комментария, а сама пересказанная запись и её фото потеряются.
    // На публичном сайте это и бессмысленная новость, и присвоение чужого.
    return 'репост чужой записи'
  }
  if (post.is_deleted === true) return 'запись удалена в VK'
  if (post.post_type && post.post_type !== 'post') return `служебный тип записи (${post.post_type})`
  return null
}

/**
 * Выбирает самый старый ещё не импортированный текстовый пост из окна wall.get.
 * VK возвращает стену от новых записей к старым; выбор первого элемента раньше
 * перескакивал через накопившийся хвост и мог навсегда оставить посты позади.
 *
 * Отклонённый пост НЕ двигает курсор — и это правильно: он останется в окне и
 * будет отклоняться снова, пока не появится годный, после чего курсор
 * перешагнёт обоих. Запереть источник это не может, потому что отсев идёт на
 * выборе, а не после создания записи.
 *
 * `poisonedIds` — посты, исчерпавшие лимит попыток импорта (см.
 * `poisonedVkPostIds`). Отсев идёт здесь же, ДО обращения к классификатору,
 * иначе каждый прогон платно дёргал бы модель ради заведомого падения.
 */
export function selectNextVkPost(
  posts: VkWallPost[],
  lastSyncedPostId: number,
  poisonedIds: ReadonlySet<number> = new Set(),
): VkPostSelection {
  const candidates = posts
    .filter((post) => post.id > lastSyncedPostId && post.text?.trim().length > 0)
    .sort((a, b) => a.id - b.id)

  const rejected: VkPostRejection[] = []
  for (const post of candidates) {
    // Лимит попыток проверяем раньше содержания: ядовитый пост уже разбирали,
    // причина его падения не в содержании, и повторять разбор незачем.
    if (poisonedIds.has(post.id)) {
      rejected.push({ id: post.id, reason: VK_POISONED_POST_REASON })
      continue
    }
    const reason = vkPostRejectionReason(post)
    if (!reason) return { post, rejected }
    rejected.push({ id: post.id, reason })
  }
  return { rejected }
}

/** Все фото-вложения поста → массив URL самого крупного размера каждого фото. */
export function extractVkPhotoUrls(post: VkWallPost): string[] {
  if (!post.attachments) return []
  const urls: string[] = []
  for (const att of post.attachments) {
    if (att.type !== 'photo' || !att.photo?.sizes?.length) continue
    const largest = att.photo.sizes.reduce((prev, curr) => (curr.width > prev.width ? curr : prev))
    if (largest?.url) urls.push(largest.url)
  }
  return urls
}

/**
 * Скачивает фото и создаёт Media, НО дедуплицирует по содержимому: считает
 * sha256 байтов и переиспользует существующую запись Media с тем же
 * `yandexSha256` (= sha файла на Я.Диске) → не плодит дубли в облаке.
 * `runCache` (sha→id) защищает от дублей в рамках одного прогона (до того как
 * afterChange успел проставить yandexSha256).
 *
 * Причина неудачи — в лог. Раньше тут стоял `catch { return null }` (и
 * `if (!res.ok) return null`), то есть сбой сети или не-OK-ответ отдавали
 * «фото нет» без единого слова: пост уходил в публикацию без картинки, и
 * отличить «фото не было у поста» от «фото не скачалось» было невозможно.
 * Результат прежний — `null` значит «фото пропущено», — но теперь след есть.
 *
 * **Предел ожидания ответа (промт КАРМАНА #1352).** Раньше здесь стоял «сырой»
 * `fetch(imageUrl)` — **единственное** обращение к внешнему сервису в проекте
 * без предела ожидания. Зависшее соединение держало запрос открытым до
 * системных дефолтов Node (≈5 минут), а фото скачиваются **последовательно**,
 * по одному на каждое фото поста — то есть одна серия зависаний = минуты
 * занятого воркера Next (автосинк живёт внутри Next-сервера). Теперь предел
 * стоит здесь же, а правило «предел ожидания ответа» живёт в одном месте —
 * `server/http/fetchWithResponseTimeout.ts` (раньше оно было приватной функцией
 * клиента Диска, и до автосинка не дошло).
 *
 * Поведение прежнее: `null` = «фото пропущено», причина — в лог.
 *
 * **Тело читается как `arrayBuffer()`, а не как `blob().arrayBuffer()`.** Байты
 * те же, но промежуточный `Blob` больше не создаётся (одна копия меньше), и
 * чтение становится **проверяемым**: у `Blob` из jsdom (тестовое окружение
 * `vitest`) нет метода `arrayBuffer()`, то есть успешный путь нельзя было бы
 * покрыть гартом вообще. Тот же идиом в проекте уже есть — например,
 * `endpoints/seed/index.ts` и `app/api/home-carousel/disk-images/route.ts`.
 */
export async function downloadDedupMedia(
  payload: Payload,
  imageUrl: string,
  filename: string,
  runCache: Map<string, number>,
): Promise<number | null> {
  try {
    const res = await fetchWithResponseTimeout(
      imageUrl,
      {},
      VK_PHOTO_DOWNLOAD_TIMEOUT_MS,
      new Error(
        `Не дождались ответа при скачивании фото за ${VK_PHOTO_DOWNLOAD_TIMEOUT_MS} мс`,
      ),
    )
    if (!res.ok) {
      payload.logger.warn(
        `[vk-auto-sync] фото не скачалось: HTTP ${res.status} (${imageUrl}) — в публикации фото не будет`,
      )
      // Ответ, который мы выбрасываем, — освобождаем: непрочитанное тело держит
      // сокет занятым (см. `server/http/releaseResponseBody.ts`). Здесь это
      // особенно заметно: скачивание идёт на **каждое фото каждого поста**, то
      // есть одна серия отказов CDN оставила бы десятки занятых соединений.
      await releaseResponseBody(res)
      return null
    }
    const buffer = Buffer.from(await res.arrayBuffer())
    const sha = crypto.createHash('sha256').update(buffer).digest('hex')

    if (runCache.has(sha)) return runCache.get(sha) as number

    const existing = await payload.find({
      collection: 'media',
      where: { yandexSha256: { equals: sha } },
      limit: 1,
      depth: 0,
      overrideAccess: true,
    })
    if (existing.docs[0]) {
      const id = Number(existing.docs[0].id)
      runCache.set(sha, id)
      return id
    }

    const doc = await payload.create({
      collection: 'media',
      overrideAccess: true,
      data: { alt: filename },
      file: { data: buffer, name: filename, mimetype: 'image/jpeg', size: buffer.length },
    })
    const id = Number(doc.id)
    runCache.set(sha, id)
    return id
  } catch (error) {
    payload.logger.warn(
      `[vk-auto-sync] фото не скачалось: ${error instanceof Error ? error.message : String(error)} (${imageUrl}) — в публикации фото не будет`,
    )
    return null
  }
}

function lexTextNode(text: string) {
  return { detail: 0, format: 0, mode: 'normal', style: '', text, type: 'text', version: 1 }
}

/**
 * Строит content поста: абзацы текста (с очисткой VK-разметки) + все фото
 * (upload-узлы, видны лентой в теле) + ссылка-призыв «Почитать в ВК» в конце
 * (завлекаем подписчиков в VK). Требует UploadFeature/LinkFeature в defaultLexical.
 */
export function buildVkPostContent(text: string, photoMediaIds: number[], sourceUrl: string | null): Post['content'] {
  const cleaned = stripVkMarkup(text || '')
  const children: Record<string, unknown>[] = []

  for (const line of cleaned.split('\n')) {
    const t = line.trim()
    if (!t) continue
    children.push({
      type: 'paragraph',
      children: [lexTextNode(t)],
      direction: 'ltr',
      format: '',
      indent: 0,
      textFormat: 0,
      version: 1,
    })
  }

  for (const id of photoMediaIds) {
    children.push({ type: 'upload', version: 3, relationTo: 'media', value: id, fields: {}, format: '' })
  }

  if (sourceUrl) {
    children.push({
      type: 'paragraph',
      direction: 'ltr',
      format: '',
      indent: 0,
      textFormat: 0,
      version: 1,
      children: [
        {
          type: 'link',
          version: 3,
          direction: 'ltr',
          format: '',
          indent: 0,
          fields: { linkType: 'custom', url: sourceUrl, newTab: true },
          children: [lexTextNode('Почитать в ВК')],
        },
      ],
    })
  }

  return {
    root: { type: 'root', children, direction: 'ltr', format: '', indent: 0, version: 1 },
  } as Post['content']
}

/** Добавляет media в галерею проекта без дублей (по id). */
export async function addPhotosToProjectGallery(
  payload: Payload,
  projectId: number | string,
  mediaIds: number[],
): Promise<void> {
  if (mediaIds.length === 0) return
  const project = await payload.findByID({ collection: 'projects', id: projectId, depth: 0, overrideAccess: true })
  const current = Array.isArray((project as { gallery?: Array<{ image?: number | string }> }).gallery)
    ? (project as { gallery: Array<{ image?: number | string }> }).gallery
    : []
  const existingIds = new Set(current.map((g) => Number(typeof g.image === 'object' ? (g.image as { id?: number }).id : g.image)))
  const toAdd = mediaIds.filter((id) => !existingIds.has(id))
  if (toAdd.length === 0) return
  const gallery = [
    ...current.map((g) => ({ image: typeof g.image === 'object' ? (g.image as { id?: number }).id : g.image })),
    ...toAdd.map((id) => ({ image: id })),
  ]
  await payload.update({
    collection: 'projects',
    id: projectId,
    data: { gallery, _status: 'published' } as Record<string, unknown>,
    overrideAccess: true,
    context: { disableRevalidate: true },
  })
}

/**
 * Основная функция синхронизации одного источника VK
 */
export async function syncVkSource(
  payload: Payload,
  sourceId: number | string,
): Promise<SyncResult> {
  const logEntry = (status: 'success' | 'error' | 'no-new-posts' | 'skipped', message: string, postId?: number) => ({
    timestamp: new Date().toISOString(),
    status,
    message,
    postId: postId ?? null,
  })

  // Живут ВНЕ try, потому что нужны в catch: без пары «какой пост» + «его
  // прежний журнал» запись об ошибке уходит без `postId`, счётчик попыток не
  // растёт, и лимит из VK_MAX_IMPORT_ATTEMPTS никогда не срабатывает — то есть
  // мина остаётся взведённой при формально сделанном фиксе.
  //
  // `syncLogAtStart` наполняется сразу после чтения источника (см. ниже) —
  // иначе сбой ДО этого места оставил бы его пустым, и catch записал бы в базу
  // журнал из одной строки вместо дописанной к истории записи.
  let attemptedPostId: number | null = null
  let syncLogAtStart: NonNullable<VkAutoSync['syncLog']> = []

  try {
    // Получаем конфигурацию источника
    const sourceDoc = await payload.findByID({
      collection: 'vk-auto-sync',
      id: sourceId,
      overrideAccess: true,
    })

    if (!sourceDoc) {
      return { success: false, status: 'error', message: 'Источник не найден' }
    }

    // Журнал источника снимаем ЗДЕСЬ — сразу после чтения источника, а не
    // позже. `catch` должен ДОПИСАТЬ в журнал запись об ошибке, а не заменить
    // историю. Раньше значение наполнялось уже ПОСЛЕ вызова шлюза, поэтому
    // любой сбой до выбора поста оставлял журнал пустым: недоступный шлюз
    // (самое частое — протухший токен) приводил к записи `syncLog` из ОДНОЙ
    // строки, то есть вся история источника исчезала. Вместе с ней исчезал
    // и счётчик попыток импорта: `poisonedVkPostIds` считает ошибки по
    // журналу, то есть обнуление журнала обнуляло и лимит попыток.
    syncLogAtStart = sourceDoc.syncLog ?? []

    if (!sourceDoc.isEnabled) {
      return { success: false, status: 'skipped', message: 'Источник отключён' }
    }

    const { groupId, sectionSlug, projectSlug, postType, lastSyncedPostId, syncIntervalHours } = sourceDoc

    // groupId теперь опциональный — пока его не подтянули из VK API (например, токен не задан),
    // синхронизация постов невозможна. Не падаем — просто помечаем и ждём токен/новой записи.
    if (!groupId) {
      const message = 'Не указан ID группы VK. Добавьте токен и сохраните источник, чтобы система подтянула ID автоматически.'
      await payload.update({
        collection: 'vk-auto-sync',
        id: sourceId,
        overrideAccess: true,
        data: {
          lastSyncStatus: 'pending',
          lastError: message,
          lastSyncAt: new Date().toISOString(),
          syncLog: [logEntry('skipped', message), ...syncLogAtStart].slice(0, 50),
        },
      })
      return { success: false, status: 'pending', message }
    }

    // Проверяем, прошло ли достаточно времени с последней синхронизации.
    //
    // Гард защищает от частых вызовов РУЧНОГО триггера; расписание задаёт
    // таймер. Без допуска эти две роли дрались, и вот как именно.
    //
    // `lastSyncAt` пишется в КОНЦЕ прогона, то есть на несколько секунд позже
    // срабатывания таймера. Значит промежуток, который видит гард, всегда
    // короче промежутка между срабатываниями на длительность прогона. Пока у
    // таймера стоял `RandomizedDelaySec=5min`, срабатывания «плавали» в пределах
    // пяти минут вокруг слота, и всякий раз, когда следующее срабатывание
    // приходилось на меньший сдвиг, чем предыдущее, промежуток проваливался
    // ниже трёх часов и прогон отбрасывался целиком.
    //
    // Замер по журналу за сутки (08.09 12:01 — 09.09 15:04): **2 отброшенных из
    // 10 срабатываний**, оба ровно по этому сценарию — 18:03:30 → 21:03:15
    // (2 ч 59 мин 45 с) и 00:03:27 → 03:03:24 (2 ч 59 мин 57 с). Прежняя оценка
    // «съедает каждый второй прогон» была выведена из одного наблюдения и
    // завышена: доля зависит от того, как легли две случайные задержки подряд.
    //
    // Допуск нужен и после снятия разброса, и это не перестраховка: при точных
    // слотах промежуток 10:00→13:00 равен ровно трём часам, а `lastSyncAt` от
    // прогона в 10:00 отстоит на секунды вперёд — без допуска этот слот
    // отбрасывался бы КАЖДЫЙ раз, уже детерминированно. Пять минут заведомо
    // перекрывают длительность прогона и заведомо меньше самого узкого
    // промежутка расписания. Ручной триггер допуск не развязывает: 5 минут
    // против часов интервала.
    const GUARD_TOLERANCE_MS = 5 * 60 * 1000
    if (sourceDoc.lastSyncAt) {
      const lastSync = new Date(sourceDoc.lastSyncAt).getTime()
      const now = Date.now()
      const intervalMs = (syncIntervalHours || 3) * 60 * 60 * 1000
      if (now - lastSync < intervalMs - GUARD_TOLERANCE_MS) {
        return { success: false, status: 'skipped', message: `Ещё не прошло ${syncIntervalHours}ч с последней проверки` }
      }
    }

    // Знак owner_id для wall.get выводим из URL источника: сообщество —
    // отрицательный (-groupId), личная страница (vk.com/idN) — положительный
    // (+userId). Тип не хранится отдельным полем, чтобы не плодить миграцию;
    // числовой id лежит в `groupId` (для user-страниц это userId).
    // Edge: личная страница, заведённая через короткое имя (vk.com/<name>, без
    // префикса id) определится как сообщество — для неё нужен URL вида vk.com/idN.
    const ident = parseVkCommunityIdentifier(sourceDoc.communityUrl)
    const ownerId = ident?.kind === 'user' ? Math.abs(groupId) : -Math.abs(groupId)

    // Получаем посты только через шлюз SARAFAN: отзыв gateway key обязан
    // действительно отзывать доступ GONBA к VK.
    const posts = await fetchVkPosts(ownerId, 10)

    if (!posts || posts.length === 0) {
      await payload.update({
        collection: 'vk-auto-sync',
        id: sourceId,
        overrideAccess: true,
        data: {
          lastSyncStatus: 'no-new-posts',
          lastSyncAt: new Date().toISOString(),
          lastError: null, // здоровый прогон — чистим возможный stale-текст ошибки
          syncLog: [logEntry('no-new-posts', 'Нет постов в сообществе'), ...syncLogAtStart].slice(0, 50),
        },
      })
      return { success: true, status: 'no-new-posts', message: 'Нет новых постов' }
    }

    // Разбираем доступный хвост от старых записей к новым, не перескакивая очередь.
    const lastId = lastSyncedPostId || 0
    // Посты, на которых мы уже сломались VK_MAX_IMPORT_ATTEMPTS раз, дальше не
    // трогаем: иначе один непроходимый пост запирает весь источник, а курсор
    // двигается только на успешном создании записи.
    const poisoned = poisonedVkPostIds(syncLogAtStart)
    const { post: newPost, rejected } = selectNextVkPost(posts, lastId, poisoned)
    attemptedPostId = newPost?.id ?? null

    // Не молчать про отсев: без этой строки первая же отфильтрованная реклама
    // выглядит ровно как «в сообществе ничего нового», и мы никогда не узнаем,
    // работает фильтр или просто тишина.
    for (const skip of rejected) {
      payload.logger.info(`[vk-auto-sync] источник ${sourceId}: пост ${skip.id} отклонён — ${skip.reason}`)
    }

    if (!newPost) {
      // Различаем «нечего брать» и «взять было что, но всё отсеяли»: иначе
      // владелец не отличит тишину в сообществе от работы фильтра.
      const detail = rejected.length
        ? `Годных постов нет: отклонено ${rejected.length} (${rejected.map((r) => r.reason).join(', ')})`
        : 'Все посты уже импортированы'
      // Прогон дошёл до конца и ошибки не встретил — значит прошлый текст ошибки
      // обязан уйти вместе со статусом. Эта ветка (самая частая: «всё уже
      // импортировано») до 2026-10-16 статус писала, а `lastError` не гасила, и в
      // проде это выглядело ровно как противоречие в таблице: `no-new-posts` и
      // рядом таймаут шлюза недельной давности (источники 4/5/7, замер 16.10).
      // Забывается ровно здесь, потому что «успех» и «зачистка» разъехались по
      // разным веткам; инвариант стережёт tests/int/vk-sync-last-error.int.spec.ts.
      await payload.update({
        collection: 'vk-auto-sync',
        id: sourceId,
        overrideAccess: true,
        data: {
          lastSyncStatus: 'no-new-posts',
          lastSyncAt: new Date().toISOString(),
          lastError: null, // здоровый прогон — чистим возможный stale-текст ошибки
          syncLog: [logEntry('no-new-posts', detail), ...syncLogAtStart].slice(0, 50),
        },
      })
      return { success: true, status: 'no-new-posts', message: detail }
    }

    // Находим проект
    const projectRes = await payload.find({
      collection: 'projects',
      overrideAccess: true,
      limit: 1,
      where: {
        slug: { equals: projectSlug },
      },
    })

    const project = projectRes.docs[0]
    if (!project) {
      throw new Error(`Проект "${projectSlug}" не найден`)
    }

    // Правила редакции — best-effort: их отсутствие или сбой чтения не должны
    // ронять синхронизацию, они лишь уточняют разбор.
    let editorial = VK_EDITORIAL_DEFAULTS
    try {
      editorial = normalizeVkEditorial(
        await payload.findGlobal({ slug: 'vkEditorialRules', overrideAccess: true, depth: 0 }),
      )
    } catch (e) {
      payload.logger.warn(`[vk-auto-sync] правила редакции недоступны, работаем без них: ${String(e)}`)
    }

    const bodyText = stripVkMarkup(newPost.text)
    const textUsable = hasUsableVkText(bodyText, editorial.minTextLength)

    // Запись без пригодного текста разбирать нечем: ни модели, ни источнику её
    // не развести. Замер 2026-09-01: две такие записи ОДНОЙ группы владелец
    // отправил в разные проекты — то есть угадывание тут не «неточно», а
    // невозможно. Что делать — решает глобал, а не код.
    if (!textUsable && editorial.noTextPolicy === 'skip') {
      // Курсор двигаем обязательно: это осознанный пропуск, а не сбой, и без
      // сдвига запись выбиралась бы каждым прогоном заново — та самая мина.
      const detail = `Запись ${newPost.id} без пригодного текста — по правилам редакции не публикуем`
      await payload.update({
        collection: 'vk-auto-sync',
        id: sourceId,
        overrideAccess: true,
        data: {
          lastSyncedPostId: newPost.id,
          lastSyncStatus: 'no-new-posts',
          lastSyncAt: new Date().toISOString(),
          lastError: null, // здоровый прогон — чистим возможный stale-текст ошибки
          syncLog: [logEntry('skipped', detail, newPost.id), ...syncLogAtStart].slice(0, 50),
        },
      })
      return { success: true, status: 'skipped', message: detail, postId: newPost.id }
    }

    const [activeProjects, categories] = await Promise.all([
      payload.find({
        collection: 'projects',
        overrideAccess: true,
        limit: 100,
        depth: 0,
        where: { isActive: { equals: true }, _status: { equals: 'published' } },
      }),
      payload.find({ collection: 'categories', overrideAccess: true, limit: 100, depth: 0 }),
    ])

    // Заголовок используется и для slug, и для классификации. Ограничиваем
    // входной текст ниже в классификаторе, чтобы большой VK-пост не раздувал
    // запрос к провайдеру.
    const cleanTitleSrc = stripVkMarkup(newPost.text)
    const title = cleanTitleSrc.length > 80 ? cleanTitleSrc.substring(0, 80).trim() + '...' : cleanTitleSrc
    // Бестекстовую запись в модель не отправляем вовсе: решить она не может, а
    // деньги за прогон возьмёт. Оставляем привязку источника и говорим прямо,
    // что запись ждёт человека, — иначе «fallback» неотличим от сбоя провайдера.
    const classifier = !textUsable
      ? {
          projectSlugs: [String(project.slug)],
          categorySlugs: [] as string[],
          rationale:
            'В записи нет пригодного текста — маршрут не определён, оставлена привязка источника, требуется ручная проверка.',
          provider: 'fallback' as const,
          model: null,
          usedFallback: true,
        }
      : await classifyVkPost({
          title,
          text: bodyText,
          rules: editorial.enabled ? editorial.rules : '',
          sourceProjectSlug: String(project.slug),
          projects: activeProjects.docs.map((candidate) => ({
            slug: String(candidate.slug),
            title: String(candidate.title),
            summary: candidate.summary,
          })),
          categories: categories.docs.map((category) => String(category.slug)),
        })

    const projectBySlug = new Map(activeProjects.docs.map((candidate) => [String(candidate.slug), candidate]))
    const selectedProjects = classifier.projectSlugs
      .map((slug) => projectBySlug.get(slug))
      .filter((candidate): candidate is (typeof activeProjects.docs)[number] => Boolean(candidate))
    const primaryProject = selectedProjects[0] || project
    const relatedProjectIds = selectedProjects
      .slice(1)
      .map((candidate) => Number(candidate.id))
      .filter((id) => Number.isFinite(id))

    if (classifier.usedFallback) {
      payload.logger.warn(`[vk-auto-sync] classifier fallback for ${groupId}/${newPost.id}: ${classifier.rationale}`)
    }

    // Находим или создаём категорию для секции
    const categoryIds: number[] = []
    if (sectionSlug) {
      const sourceCategory = categories.docs.find((category) => category.slug === sectionSlug)
      if (sourceCategory) {
        categoryIds.push(Number(sourceCategory.id))
      } else {
        const catDoc = await payload.create({
          collection: 'categories',
          overrideAccess: true,
          data: {
            title: sectionSlug,
            slug: sectionSlug,
          },
        })
        categoryIds.push(typeof catDoc.id === 'number' ? catDoc.id : Number(catDoc.id))
      }
    }

    const categoryBySlug = new Map(categories.docs.map((category) => [String(category.slug), category]))
    for (const slug of classifier.categorySlugs) {
      const categoryId = categoryBySlug.get(slug)?.id
      if (categoryId != null) categoryIds.push(Number(categoryId))
    }
    const uniqueCategoryIds = [...new Set(categoryIds.filter((id) => Number.isFinite(id)))]

    // Скачиваем ВСЕ фото поста с дедупом по содержимому (не плодим дубли в облаке).
    const photoUrls = extractVkPhotoUrls(newPost)
    const runCache = new Map<string, number>()
    const photoMediaIds: number[] = []
    for (let pi = 0; pi < photoUrls.length; pi++) {
      const id = await downloadDedupMedia(payload, photoUrls[pi], `vk-${groupId}-${newPost.id}-${pi}.jpg`, runCache)
      if (id != null) photoMediaIds.push(id)
    }
    const heroImageId: number | undefined = photoMediaIds[0]

    // Slug: стабильный префикс `vk-<groupId>-<postId>` гарантирует уникальность
    // между группами и между постами одной группы, даже если text-suffix пуст
    // (emoji-only / только пунктуация). Text-suffix добавляется для читаемости URL.
    // Правила построения — в `server/integrations/vkSlug.ts` (общие с ручной
    // публикацией из очереди: иначе один и тот же VK-пост получил бы два разных
    // slug'а и мог бы попасть на сайт дважды).
    const slugStable = vkStableSlug(groupId, newPost.id)
    const slug = vkPostSlug(groupId, newPost.id, title)

    // Idempotency по СТАБИЛЬНОМУ ключу `vk-<groupId>-<postId>` (а НЕ по полному slug):
    // text-suffix или смена формата генерации не должны плодить дубль. Грубо берём
    // кандидатов через `like` (Payload `like` = contains) по общей подстроке обоих
    // семейств slug'ов, затем якорный отбор matchesVkSlugFamily — чтобы
    // `vk-123-41` не совпал с `vk-123-417`. Найден — двигаем lastSyncedPostId,
    // чтобы следующий запуск перешёл дальше.
    //
    // Кандидаты берём по подстроке `<groupId>-<postId>`, а не по `vk-<groupId>-<postId>`:
    // ручная публикация из очереди до 02.12 выдавала slug без префикса `vk-`, и её
    // посты автосинк не видел — то есть импортировал тот же VK-пост заново. Теперь
    // видно оба семейства, а якорный отбор не даёт склеить разные посты.
    //
    // **Публикация под замком** (общее правило — `server/integrations/vkPublish.ts`):
    // проверка «этот VK-пост уже на сайте?» и создание поста неразделимы. Иначе
    // ручная публикация из очереди (тот же процесс) вклинивалась бы между ними —
    // и один и тот же VK-пост попадал на сайт дважды, под двумя URL. Замок берут
    // оба пути, и ключ у них общий: `vk:<groupId>:<postId>`.
    const outcome = await withVkPostLock(
      vkPostLockKey(groupId, newPost.id),
      async (): Promise<
        | { published: PublishedVkPost; postDoc?: undefined }
        | { published?: undefined; postDoc: { id: number | string } }
      > => {
        const published = await findPublishedVkPost(payload, groupId, newPost.id)
        if (published) return { published }

        // Создаём пост
        try {
          const postDoc = await payload.create({
            collection: 'posts',
            overrideAccess: true,
            data: {
              title,
              slug,
              postType: postType || 'news',
              project: Number(primaryProject.id),
              relatedProjects: relatedProjectIds,
              categories: uniqueCategoryIds,
              content: buildVkPostContent(newPost.text, photoMediaIds, vkPostUrl(ownerId, newPost.id)),
              ...(heroImageId ? { heroImage: heroImageId } : {}),
              meta: {
                title,
                description: stripVkMarkup(newPost.text).substring(0, 150),
                ...(heroImageId ? { image: heroImageId } : {}),
              },
              vkClassification: {
                provider: classifier.provider,
                model: classifier.model,
                projectSlugs: classifier.projectSlugs,
                categorySlugs: classifier.categorySlugs,
                rationale: classifier.rationale,
                // usage приходит только от живого вызова провайдера; у fallback его нет — ключ
                // тогда не пишется вовсе, и SQL по usage считает ровно ответившие вызовы.
                ...(classifier.usage ? { usage: classifier.usage } : {}),
                sourceProjectSlug: String(project.slug),
              },
              _status: 'published',
            },
            context: {
              disableRevalidate: true,
            },
          })
          return { postDoc }
        } catch (error) {
          // Тот же slug занял кто-то ещё — то есть пост этого VK-поста уже на
          // сайте. Раньше это было исключение, и **весь прогон источника**
          // помечался ошибкой; теперь — штатная ветка «уже импортирован».
          // Если уникальность нарушена на чём-то другом — ошибка настоящая, и
          // она уходит наверх как прежде.
          if (!isUniqueViolation(error)) throw error
          const raced = await findPublishedVkPost(payload, groupId, newPost.id)
          if (!raced) throw error
          return { published: raced }
        }
      },
    )

    if (outcome.published) {
      await payload.update({
        collection: 'vk-auto-sync',
        id: sourceId,
        overrideAccess: true,
        data: {
          lastSyncedPostId: newPost.id,
          lastSyncStatus: 'success',
          lastSyncAt: new Date().toISOString(),
          lastError: null, // здоровый прогон — чистим возможный stale-текст ошибки
        },
      })
      return {
        success: true,
        status: 'success',
        message: `Пост vk_id=${newPost.id} уже импортирован ранее (slug=${outcome.published.slug ?? slugStable})`,
        postId: newPost.id,
      }
    }

    const postDoc = outcome.postDoc
    const createdPostId = typeof postDoc.id === 'number' ? postDoc.id : Number(postDoc.id)

    // Все фото поста → в галерею проекта (без дублей по media id).
    if (photoMediaIds.length > 0) {
      for (const galleryProject of selectedProjects.length > 0 ? selectedProjects : [project]) {
        try {
          await addPhotosToProjectGallery(payload, galleryProject.id, photoMediaIds)
        } catch (e) {
          payload.logger.warn(
            `[vk-auto-sync] Не удалось добавить фото в галерею проекта ${galleryProject.id}: ${String(e)}`,
          )
        }
      }
    }

    // Обновляем источник. Успешный прогон в журнал не пишем (иначе он забьётся
    // рутиной) — КРОМЕ записи, ушедшей без разбора: политика `manual` тем и
    // отличается от `source`, что оставляет след, по которому запись потом
    // найдут руками. Без этой строки выбор владельца был бы косметическим.
    const newTotal = (sourceDoc.totalImported || 0) + 1
    const manualCheckNeeded = !textUsable && editorial.noTextPolicy === 'manual'
    await payload.update({
      collection: 'vk-auto-sync',
      id: sourceId,
      overrideAccess: true,
      data: {
        lastSyncedPostId: newPost.id,
        lastSyncStatus: 'success',
        lastSyncAt: new Date().toISOString(),
        totalImported: newTotal,
        lastError: null, // здоровый прогон — чистим возможный stale-текст ошибки
        ...(manualCheckNeeded
          ? {
              syncLog: [
                logEntry(
                  'skipped',
                  `Запись ${newPost.id} без пригодного текста: опубликована в проект источника, маршрут не определён — нужна ручная проверка`,
                  newPost.id,
                ),
                ...syncLogAtStart,
              ].slice(0, 50),
            }
          : {}),
      },
    })

    return {
      success: true,
      status: 'success',
      message: `Импортирован пост #${newPost.id} → пост CMS #${createdPostId}`,
      postId: newPost.id,
      newPostId: createdPostId,
    }
  } catch (error) {
    const baseMessage = error instanceof Error ? error.message : String(error)

    // Payload ValidationError кладёт детальный per-field разбор в `error.data.errors`
    // (см. web/node_modules/payload/dist/errors/ValidationError.js). Без этого в
    // lastError остаётся только "Следующее поле недействительно: slug" без причины
    // (required / unique / minLength / ...).
    let details = ''
    const data = (error as { data?: { errors?: Array<{ path?: string; message?: string }> } })?.data
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      details = ' | ' + data.errors
        .map((e) => `${e.path ?? '?'}: ${e.message ?? '?'}`)
        .join('; ')
    }
    const errorMessage = (baseMessage + details).substring(0, 500)

    try {
      await payload.update({
        collection: 'vk-auto-sync',
        id: sourceId,
        overrideAccess: true,
        data: {
          lastSyncStatus: 'error',
          lastSyncAt: new Date().toISOString(),
          lastError: errorMessage,
          // Запись об ошибке ОБЯЗАНА нести postId: по ней и только по ней
          // считаются попытки (`poisonedVkPostIds`). Без неё непроходимый пост
          // запирал бы источник вечно, как было до 2026-09-01.
          // Если упали ДО выбора поста (недоступен шлюз, нет источника),
          // attemptedPostId === null — такая запись в счёт не идёт, и это
          // правильно: винить конкретный пост в общем сбое нельзя.
          syncLog: [
            logEntry('error', errorMessage, attemptedPostId ?? undefined),
            ...syncLogAtStart,
          ].slice(0, 50),
        },
      })
    } catch {
      // ignore
    }

    return { success: false, status: 'error', message: errorMessage }
  }
}

// ≈24ч при интервале синхронизации 3ч — как часто повторять алерт при ДЛИТЕЛЬНОМ
// сбое (heartbeat), чтобы долгий инцидент не «замолкал» после первого срабатывания.
const VK_SYNC_ALERT_HEARTBEAT_RUNS = 8

// Счётчик подряд идущих прогонов, где ВСЕ опрошенные источники упали. Живёт в
// памяти процесса gonba.service (внешний timer бьёт по одному long-running Next).
// Сбрасывается на первом здоровом прогоне и при рестарте сервиса.
let vkConsecutiveAllFailRuns = 0

/**
 * Решает, писать ли громкий `VK_SYNC_ALERT` на этом прогоне.
 *
 * Дедуп спама (раньше маркер писался на КАЖДОМ «все упали» прогоне, т.е. каждые
 * ~3ч): алертим на ВХОДЕ в состояние «все упали» (1-й провал — мгновенное
 * обнаружение, не задерживаем) и затем раз в `VK_SYNC_ALERT_HEARTBEAT_RUNS`
 * подряд-провалов (напоминание при долгом сбое), а на промежуточных — молчим.
 * Любой здоровый прогон сбрасывает счётчик.
 *
 * Чистая функция — состояние (`prevConsecutiveAllFail`) держит вызывающий, чтобы
 * логика тестировалась без модульного состояния и без БД.
 */
export function decideVkSyncAlert(input: {
  attempted: number
  errored: number
  prevConsecutiveAllFail: number
}): { allFailing: boolean; consecutiveAllFail: number; emit: boolean } {
  const allFailing = input.attempted > 0 && input.errored === input.attempted
  const consecutiveAllFail = allFailing ? input.prevConsecutiveAllFail + 1 : 0
  const emit =
    allFailing && (consecutiveAllFail === 1 || consecutiveAllFail % VK_SYNC_ALERT_HEARTBEAT_RUNS === 0)
  return { allFailing, consecutiveAllFail, emit }
}

/**
 * Запускает синхронизацию всех активных источников
 * С задержкой между источниками для защиты от rate limit
 */
export async function syncAllVkSources(payload: Payload): Promise<SyncResult[]> {
  const sources = await payload.find({
    collection: 'vk-auto-sync',
    overrideAccess: true,
    limit: 100,
    where: {
      isEnabled: { equals: true },
    },
  })

  const results: SyncResult[] = []

  for (let i = 0; i < sources.docs.length; i++) {
    const source = sources.docs[i]

    // Задержка между источниками (VK rate limit protection)
    if (i > 0) {
      await sleep(VK_API_DELAY_MS)
    }

    const result = await syncVkSource(payload, source.id)
    results.push(result)
  }

  // Health-мониторинг: майский инцидент — VK-токены протухли 27 мая, auto-sync
  // молча падал 2.5 дня (никто не смотрел last_sync_status=error). Здесь — громкий,
  // greppable маркер в лог при «ни один опрошенный источник не отработал».
  // `attempted` = источники, реально дошедшие до VK API (success / no-new-posts / error);
  // skipped (интервал/отключён) и pending (нет groupId) не считаем — они не пробовали.
  const attempted = results.filter(
    (r) => r.status === 'success' || r.status === 'no-new-posts' || r.status === 'error',
  )
  const errored = results.filter((r) => r.status === 'error')
  const decision = decideVkSyncAlert({
    attempted: attempted.length,
    errored: errored.length,
    prevConsecutiveAllFail: vkConsecutiveAllFailRuns,
  })
  vkConsecutiveAllFailRuns = decision.consecutiveAllFail
  if (decision.emit) {
    payload.logger.error(
      `[vk-auto-sync] VK_SYNC_ALERT (провал #${decision.consecutiveAllFail} подряд): ни один из ${attempted.length} ` +
        `опрошенных VK-источников не отработал успешно (все в ошибке). Проверь SARAFAN_GATEWAY_KEY, ` +
        `доступность шлюза и last_error источников. ` +
        `Ошибки: ${errored.map((r) => r.message).join(' || ').slice(0, 300)}`,
    )
  }

  return results
}
