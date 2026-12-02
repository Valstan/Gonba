import { describe, expect, it } from 'vitest'

import {
  currencySymbol,
  formatPrice,
} from '@/utilities/formatPrice'
import {
  matchesStableVkSlug,
  matchesVkSlugFamily,
  vkLegacyStableSlug,
  vkPostSlug,
  vkSlugNeedle,
  vkSlugSuffix,
  vkStableSlug,
  vkStableSlugFamilies,
} from '@/server/integrations/vkSlug'
import { adminOnly } from '@/access/adminOnly'
import { adminOrEditor } from '@/access/adminOrEditor'
import { adminOrEditorField } from '@/access/adminOrEditorField'
import { adminOrManager } from '@/access/adminOrManager'
import { adminOrSelf } from '@/access/adminOrSelf'
import { messagesPublicRead } from '@/access/messagesPublicRead'
import { publicVisibleOrStaff } from '@/access/publicVisibleOrStaff'

/**
 * Промт КАРМАНА #893 — «безопасное обслуживание».
 *
 * Контур прогона — **один VK-пост не должен попасть на сайт дважды** + **одна
 * цена на сайте + один механизм проверки роли**.
 *
 * **Что было (главное).** Идентичность VK-поста («какой это пост») кодировалась
 * в slug двумя несовместимыми способами:
 *
 *   - автосинк (`server/integrations/vk-auto-sync.ts`): `vk-<groupId>-<postId>-<суффикс>`;
 *   - ручная публикация из очереди (`app/api/vk-import/queue/[id]/publish/route.ts`):
 *     `<groupId>-<postId>-<суффикс>` — без префикса `vk-`, с другой таблицей
 *     транслитерации и без ограничения длины.
 *
 * Автосинк ищет «уже импортирован» по стабильному ключу `vk-<groupId>-<postId>`
 * (`matchesStableVkSlug`), ручной маршрут — по ТОЧНОМУ полному slug'у. Поэтому
 * один и тот же VK-пост, пройденный обоими путями, **не видел друг друга** и
 * мог быть опубликован дважды (в любом порядке): две записи на сайте, два URL,
 * две карточки в ленте.
 *
 * **Что стало.** Правила slug'ов живут в одном модуле
 * (`server/integrations/vkSlug.ts`), оба пути строят slug одинаково, а поиск
 * дубля узнаёт оба семейства ключей (канонический `vk-…` и legacy `<group>-…`,
 * под которым остались посты, опубликованные до 02.12).
 *
 * **Проверка на старом коде:** `git stash push -u -- web/src` — файл падает
 * (модулей `vkSlug`/`formatPrice` ещё нет). Часть проверок, не зависящих от
 * новых модулей, вынесена в `safe-maintenance-893-guards.int.spec.ts` — там
 * падения идут по УТВЕРЖДЕНИЯМ (в исходниках остались вторые копии правил).
 */

/** Неразрывный пробел в ru-RU → обычный, чтобы литералы в тесте читались. */
const flat = (value: string): string => value.replace(/\s/g, ' ')

describe('#893 — slug VK-постов: один канон на оба пути публикации', () => {
  it('канонический slug: стабильный ключ + читаемый суффикс', () => {
    expect(vkStableSlug(226176537, 41)).toBe('vk-226176537-41')
    expect(vkPostSlug(226176537, 41, 'Привет')).toBe('vk-226176537-41-privet')
  })

  it('без читаемого суффикса остаётся сам стабильный ключ (уникальность не теряется)', () => {
    expect(vkPostSlug(226176537, 41, '')).toBe('vk-226176537-41')
    expect(vkPostSlug(226176537, 41, '!!!')).toBe('vk-226176537-41')
  })

  it('суффикс транслитерируется по канону автосинка (ё→yo, х→kh, щ→shch)', () => {
    expect(vkSlugSuffix('Ночёвка')).toBe('nochyovka')
    expect(vkSlugSuffix('Хохлома')).toBe('khokhloma')
    expect(vkSlugSuffix('Щука')).toBe('shchuka')
  })

  it('один и тот же VK-пост узнаётся в обоих семействах slug (главный анти-дубль-инвариант)', () => {
    // Канонический формат (автосинк и новые ручные публикации).
    expect(matchesVkSlugFamily('vk-226176537-41', 226176537, 41)).toBe(true)
    expect(matchesVkSlugFamily('vk-226176537-41-privet', 226176537, 41)).toBe(true)
    // Legacy-формат (ручная публикация до 02.12) — тоже узнаётся.
    expect(matchesVkSlugFamily('226176537-41', 226176537, 41)).toBe(true)
    expect(matchesVkSlugFamily('226176537-41-privet', 226176537, 41)).toBe(true)
  })

  it('чужие посты НЕ склеиваются: другой postId, другая группа, похожий префикс', () => {
    expect(matchesVkSlugFamily('vk-226176537-410', 226176537, 41)).toBe(false)
    expect(matchesVkSlugFamily('vk-226176537-410-privet', 226176537, 41)).toBe(false)
    expect(matchesVkSlugFamily('226176537-410', 226176537, 41)).toBe(false)
    expect(matchesVkSlugFamily('vk-999-41', 226176537, 41)).toBe(false)
    expect(matchesVkSlugFamily('post-vk-226176537-41', 226176537, 41)).toBe(false)
    expect(matchesVkSlugFamily(null, 226176537, 41)).toBe(false)
    expect(matchesVkSlugFamily(undefined, 226176537, 41)).toBe(false)
  })

  it('якорный матч по одному ключу работает как прежде (инвариант не сломан)', () => {
    expect(matchesStableVkSlug('vk-123-41', 'vk-123-41')).toBe(true)
    expect(matchesStableVkSlug('vk-123-41-privet-mir', 'vk-123-41')).toBe(true)
    expect(matchesStableVkSlug('vk-123-417', 'vk-123-41')).toBe(false)
  })

  it('«игла» для грубого отбора в БД содержится в slug-ах обоих семейств', () => {
    // Payload `like` = contains: если бы игла подходила только одному семейству,
    // дубль всё равно проскочил бы в другую сторону.
    const needle = vkSlugNeedle(226176537, 41)
    expect(needle).toBe('226176537-41')
    expect('vk-226176537-41-privet').toContain(needle)
    expect('226176537-41-privet').toContain(needle)
  })

  it('набор семейств ключей: сначала канон, потом legacy', () => {
    expect(vkStableSlugFamilies(226176537, 41)).toEqual([
      'vk-226176537-41',
      vkLegacyStableSlug(226176537, 41),
    ])
  })
})

describe('#893 — цена на сайте: один формат', () => {
  it('рубль: число с разделителями + знак', () => {
    expect(flat(formatPrice(1800, 'RUB') ?? '')).toBe('1 800 ₽')
    expect(formatPrice(1800, 'RUB')).toBe(`${(1800).toLocaleString('ru-RU')} ₽`)
  })

  it('доллар и евро — свои знаки, а не код валюты', () => {
    expect(flat(formatPrice(1800, 'USD') ?? '')).toBe('1 800 $')
    expect(flat(formatPrice(1800, 'EUR') ?? '')).toBe('1 800 €')
  })

  it('пустой код валюты = RUB (такой дефолт в коллекциях)', () => {
    expect(currencySymbol(null)).toBe('₽')
    expect(currencySymbol(undefined)).toBe('₽')
    expect(currencySymbol('')).toBe('₽')
  })

  it('неизвестный код валюты показывается как есть — молча подменять нельзя', () => {
    expect(currencySymbol('CHF')).toBe('CHF')
  })

  it('цены нет — возвращается null, а не «null ₽» (был видимый дефект)', () => {
    expect(formatPrice(null, 'RUB')).toBeNull()
    expect(formatPrice(undefined, 'RUB')).toBeNull()
    expect(formatPrice(Number.NaN, 'RUB')).toBeNull()
    expect(formatPrice(Number.POSITIVE_INFINITY, 'RUB')).toBeNull()
  })

  it('ноль — это цена, а не «цены нет»', () => {
    expect(flat(formatPrice(0, 'RUB') ?? '')).toBe('0 ₽')
  })
})

describe('#893 — проверка роли: один механизм, прежние ответы', () => {
  const call = (rule: unknown, user: unknown): unknown =>
    (rule as (args: unknown) => unknown)({ req: { user } })

  const admin = { id: 1, roles: ['admin'] }
  const editor = { id: 2, roles: ['editor'] }
  const manager = { id: 3, roles: ['manager'] }
  const plain = { id: 4, roles: ['viewer'] }

  it('adminOnly — только админ', () => {
    expect(call(adminOnly, admin)).toBe(true)
    expect(call(adminOnly, editor)).toBe(false)
    expect(call(adminOnly, manager)).toBe(false)
    expect(call(adminOnly, plain)).toBe(false)
    expect(call(adminOnly, null)).toBe(false)
    expect(call(adminOnly, undefined)).toBe(false)
  })

  it('adminOrEditor / adminOrEditorField — админ или редактор', () => {
    expect(call(adminOrEditor, admin)).toBe(true)
    expect(call(adminOrEditor, editor)).toBe(true)
    expect(call(adminOrEditor, manager)).toBe(false)
    expect(call(adminOrEditor, plain)).toBe(false)
    expect(call(adminOrEditor, null)).toBe(false)

    expect(call(adminOrEditorField, admin)).toBe(true)
    expect(call(adminOrEditorField, editor)).toBe(true)
    expect(call(adminOrEditorField, manager)).toBe(false)
    expect(call(adminOrEditorField, plain)).toBe(false)
  })

  it('adminOrManager — админ или менеджер', () => {
    expect(call(adminOrManager, admin)).toBe(true)
    expect(call(adminOrManager, manager)).toBe(true)
    expect(call(adminOrManager, editor)).toBe(false)
    expect(call(adminOrManager, plain)).toBe(false)
  })

  it('adminOrSelf — админу всё, остальным только своя запись', () => {
    expect(call(adminOrSelf, admin)).toBe(true)
    expect(call(adminOrSelf, plain)).toEqual({ id: { equals: 4 } })
    expect(call(adminOrSelf, null)).toBe(false)
  })

  it('роли-не-массив трактуются как «роли нет» (как было)', () => {
    expect(call(adminOnly, { id: 5, roles: 'admin' })).toBe(false)
    expect(call(adminOrEditor, { id: 5, roles: 'admin' })).toBe(false)
    expect(call(adminOrManager, { id: 5, roles: 'admin' })).toBe(false)
  })

  it('публичное чтение: персоналу — true, остальным — Where-фильтр', () => {
    expect(call(messagesPublicRead, admin)).toBe(true)
    expect(call(messagesPublicRead, editor)).toBe(true)
    expect(call(messagesPublicRead, plain)).toEqual({ isModerated: { not_equals: true } })
    expect(call(messagesPublicRead, null)).toEqual({ isModerated: { not_equals: true } })

    expect(call(publicVisibleOrStaff, admin)).toBe(true)
    expect(call(publicVisibleOrStaff, editor)).toBe(true)
    expect(call(publicVisibleOrStaff, plain)).toEqual({ status: { equals: 'visible' } })
    expect(call(publicVisibleOrStaff, null)).toEqual({ status: { equals: 'visible' } })
  })
})
