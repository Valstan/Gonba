import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Payload } from 'payload'
import { describe, expect, it } from 'vitest'

import {
  findPublishedVkPost,
  isUniqueViolation,
  vkPostLockKey,
  withVkPostLock,
} from '@/server/integrations/vkPublish'

/**
 * Промт КАРМАНА #1317 — «безопасное обслуживание». Публикация VK-поста:
 * идентичность поста и гонка за slug.
 *
 * Без БД и без сети: подставной Payload и чистые функции.
 *
 * Что охраняет:
 *   1. **Правило «этот VK-пост уже на сайте?» — одно место.** Отбор по семейству
 *      slug'ов (`vkSlugNeedle` + `matchesVkSlugFamily`) больше не пишется руками
 *      в путях публикации: иначе копии снова разойдутся, и дубль поста вернётся.
 *   2. **Гонка закрыта.** Оба пути публикации (автосинк и ручная публикация из
 *      очереди) берут **тот же** внутрипроцессный замок на ключ
 *      `vk:<groupId>:<postId>`: иначе второй путь вклинивается между «проверил»
 *      и «создал» — и один и тот же VK-пост попадает на сайт дважды.
 *   3. **Нарушение уникальности — не 500.** Проигравший гонку уходит в штатную
 *      ветку «уже опубликован», а не наружу как ошибка.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')
const SRC = path.join(WEB_ROOT, 'src')

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === '.next') continue
      walk(full, out)
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

const rel = (file: string): string => path.relative(WEB_ROOT, file).replace(/\\/g, '/')

/** Подставной Payload: отдаёт заранее заданные документы и запоминает запрос. */
const fakePayload = (docs: Array<{ id: number; slug: string | null }>) => {
  const calls: Array<Record<string, unknown>> = []
  const payload = {
    find: async (args: Record<string, unknown>) => {
      calls.push(args)
      return { docs }
    },
  } as unknown as Payload
  return { payload, calls }
}

describe('#1317 — отбор «уже опубликованного поста этого VK-поста»', () => {
  it('находит пост по каноническому стабильному ключу', async () => {
    const { payload } = fakePayload([{ id: 7, slug: 'vk-123-41' }])
    const found = await findPublishedVkPost(payload, 123, 41)
    expect(found).toEqual({ id: 7, slug: 'vk-123-41' })
  })

  it('находит пост с текстовым суффиксом (URL-читаемость)', async () => {
    const { payload } = fakePayload([{ id: 8, slug: 'vk-123-41-privet-mir' }])
    const found = await findPublishedVkPost(payload, 123, 41)
    expect(found?.id).toBe(8)
  })

  it('находит legacy-пост (без префикса vk-) — тот же VK-пост', async () => {
    const { payload } = fakePayload([{ id: 9, slug: '123-41-staryj-post' }])
    const found = await findPublishedVkPost(payload, 123, 41)
    expect(found?.id).toBe(9)
  })

  it('НЕ путает другой postId с тем же префиксом (vk-123-417 ≠ vk-123-41)', async () => {
    const { payload } = fakePayload([{ id: 10, slug: 'vk-123-417' }])
    const found = await findPublishedVkPost(payload, 123, 41)
    expect(found).toBeNull()
  })

  it('НЕ путает другую группу с тем же postId', async () => {
    const { payload } = fakePayload([{ id: 11, slug: 'vk-999-41' }])
    const found = await findPublishedVkPost(payload, 123, 41)
    expect(found).toBeNull()
  })

  it('нет подходящего поста → null', async () => {
    const { payload } = fakePayload([])
    const found = await findPublishedVkPost(payload, 123, 41)
    expect(found).toBeNull()
  })

  it('запрос идёт по общей подстроке семейств slug’ов (грубый отбор) — иначе legacy-посты не видны', async () => {
    const { payload, calls } = fakePayload([])
    await findPublishedVkPost(payload, 123, 41)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      collection: 'posts',
      where: { slug: { like: '123-41' } },
      overrideAccess: true,
    })
  })
})

describe('#1317 — нарушение уникальности (slug занят) распознаётся', () => {
  it('postgres 23505 — прямо в ошибке', () => {
    expect(isUniqueViolation({ code: '23505', message: 'duplicate key' })).toBe(true)
  })

  it('postgres 23505 — в цепочке cause (драйвер → Drizzle → Payload)', () => {
    expect(isUniqueViolation({ message: 'wrap', cause: { code: '23505' } })).toBe(true)
    expect(isUniqueViolation({ cause: { cause: { code: '23505' } } })).toBe(true)
  })

  it('postgres 23505 — только по тексту (код потерялся)', () => {
    expect(
      isUniqueViolation({ message: 'duplicate key value violates unique constraint "posts_slug_key"' }),
    ).toBe(true)
  })

  it('чужая ошибка БД (23503 — внешний ключ) — не уникальность', () => {
    expect(isUniqueViolation({ code: '23503', message: 'foreign key violation' })).toBe(false)
  })

  it('обычная ошибка — не уникальность', () => {
    expect(isUniqueViolation(new Error('boom'))).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
    expect(isUniqueViolation('строка')).toBe(false)
  })
})

describe('#1317 — публикация одного VK-поста сериализована (гонка закрыта)', () => {
  it('два захвата одного ключа НЕ идут одновременно', async () => {
    const events: string[] = []
    const critical = async (name: string, delay: number) =>
      withVkPostLock('vk:123:41', async () => {
        events.push(`вход:${name}`)
        await new Promise((resolve) => setTimeout(resolve, delay))
        events.push(`выход:${name}`)
      })

    await Promise.all([critical('A', 30), critical('B', 1)])

    // B не мог войти, пока A не вышел: без замка порядок был бы
    // «вход:A, вход:B, …» — и второй путь увидел бы «поста ещё нет».
    expect(events).toEqual(['вход:A', 'выход:A', 'вход:B', 'выход:B'])
  })

  it('разные ключи не блокируют друг друга', async () => {
    const events: string[] = []
    const critical = async (name: string, key: string) =>
      withVkPostLock(key, async () => {
        events.push(`вход:${name}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
        events.push(`выход:${name}`)
      })

    await Promise.all([critical('A', 'vk:1:1'), critical('B', 'vk:2:2')])

    expect(events).toHaveLength(4)
    expect(events.indexOf('вход:B')).toBeLessThan(events.indexOf('выход:A'))
  })

  it('исключение в критической секции не оставляет замок запертым', async () => {
    await expect(
      withVkPostLock('vk:9:9', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    await expect(withVkPostLock('vk:9:9', async () => 'ok')).resolves.toBe('ok')
  })

  it('ключ замка одинаков для обоих путей и однозначен', () => {
    expect(vkPostLockKey(123, 41)).toBe('vk:123:41')
    expect(vkPostLockKey(123, 41)).toBe(vkPostLockKey(123, 41))
    expect(vkPostLockKey(123, 41)).not.toBe(vkPostLockKey(123, 42))
  })
})

describe('#1317 — правило публикации живёт в одном месте (статические гварды)', () => {
  const files = walk(SRC)

  const usersOf = (needle: string): string[] =>
    files
      .filter((file) => readFileSync(file, 'utf8').includes(needle))
      .map(rel)
      .sort()

  it('отбор по семейству slug’ов (vkSlugNeedle) — только в vkSlug.ts и vkPublish.ts', () => {
    expect(usersOf('vkSlugNeedle(')).toEqual([
      'src/server/integrations/vkPublish.ts',
      'src/server/integrations/vkSlug.ts',
    ])
  })

  it('якорный отбор (matchesVkSlugFamily) — только в vkSlug.ts и vkPublish.ts', () => {
    expect(usersOf('matchesVkSlugFamily(')).toEqual([
      'src/server/integrations/vkPublish.ts',
      'src/server/integrations/vkSlug.ts',
    ])
  })

  it('оба пути публикации берут общий отбор и общий замок', () => {
    const callers = [
      'src/app/api/vk-import/queue/[id]/publish/route.ts',
      'src/server/integrations/vk-auto-sync.ts',
    ]
    for (const caller of callers) {
      const text = readFileSync(path.join(WEB_ROOT, caller), 'utf8')
      expect(text, caller).toContain('findPublishedVkPost')
      expect(text, caller).toContain('withVkPostLock')
      expect(text, caller).toContain('vkPostLockKey')
      expect(text, caller).toContain('isUniqueViolation')
    }
  })

  it('замок берётся на ключ той же VK-идентичности в обоих путях', () => {
    for (const caller of [
      'src/app/api/vk-import/queue/[id]/publish/route.ts',
      'src/server/integrations/vk-auto-sync.ts',
    ]) {
      const text = readFileSync(path.join(WEB_ROOT, caller), 'utf8')
      expect(text, caller).toMatch(
        /vkPostLockKey\((?:sourceGroupId|groupId),\s*(?:sourcePostId|newPost\.id)\)/,
      )
    }
  })
})
