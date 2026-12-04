import { describe, expect, it } from 'vitest'

import deepMerge from '@/utilities/deepMerge'
import { readIntegerId, readJsonObject } from '@/utilities/requestBody'

/**
 * Разбор тела запроса и слияние объектов — два места, где «край» раньше доходил
 * до необработанного исключения.
 */

const jsonRequest = (body: string) =>
  new Request('http://localhost/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })

describe('readJsonObject', () => {
  it('объект разбирается как есть', async () => {
    await expect(readJsonObject(jsonRequest('{"id":7,"body":"текст"}'))).resolves.toEqual({
      id: 7,
      body: 'текст',
    })
  })

  it('битое тело → null, а не исключение', async () => {
    await expect(readJsonObject(jsonRequest('{не json'))).resolves.toBeNull()
  })

  it('пустое тело → null', async () => {
    await expect(readJsonObject(jsonRequest(''))).resolves.toBeNull()
  })

  it('массив и null → null (это не объект)', async () => {
    await expect(readJsonObject(jsonRequest('[1,2]'))).resolves.toBeNull()
    await expect(readJsonObject(jsonRequest('null'))).resolves.toBeNull()
  })
})

describe('readIntegerId', () => {
  it('целое число проходит', () => {
    expect(readIntegerId(42)).toBe(42)
  })

  it('не число и не целое → null', () => {
    expect(readIntegerId('42')).toBeNull()
    expect(readIntegerId(4.2)).toBeNull()
    expect(readIntegerId(undefined)).toBeNull()
  })

  it('ноль и отрицательное → null (промт КАРМАНА #1204)', () => {
    // Раньше эти значения возвращались как есть, а гвард вызывающего `if (!id)`
    // отсекал ноль и **не** отсекал отрицательные: `-5` доезжал до БД как id.
    expect(readIntegerId(0)).toBeNull()
    expect(readIntegerId(-5)).toBeNull()
  })
})

describe('deepMerge', () => {
  it('null в source не роняет (было: Object.keys(null) → TypeError)', () => {
    expect(() => deepMerge({ a: 1 }, null)).not.toThrow()
    expect(deepMerge({ a: 1 }, null)).toEqual({ a: 1 })
  })

  it('вложенные объекты сливаются', () => {
    expect(deepMerge({ a: { x: 1, y: 2 } }, { a: { y: 3 } })).toEqual({ a: { x: 1, y: 3 } })
  })

  it('новый ключ добавляется, существующий переопределяется', () => {
    expect(deepMerge({ a: 1 }, { b: 2 })).toEqual({ a: 1, b: 2 })
    expect(deepMerge({ a: 1 }, { a: 2 })).toEqual({ a: 2 })
  })

  it('исходный объект не мутируется', () => {
    const target = { a: { x: 1 } }
    deepMerge(target, { a: { y: 2 } })
    expect(target).toEqual({ a: { x: 1 } })
  })
})
