import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'

import { fetchWithResponseTimeout } from '@/server/http/fetchWithResponseTimeout'
import { releaseResponseBody } from '@/server/http/releaseResponseBody'

import type { User } from '../payload-types'
import { readPositiveIntEnv } from './env'
import { getClientSideURL } from './getURL'

/**
 * Предел ожидания ответа при самозапросе `/api/users/me`, мс.
 *
 * **Почему он нужен.** Запрос идёт на **публичный** адрес (первый кандидат —
 * `getClientSideURL()`), то есть через внешний CDN/nginx. Без предела
 * зависшее соединение держит рендер страницы открытым до системных дефолтов
 * Node (≈5 минут на заголовки) — то есть страница «висит» вместо отказа.
 * Отказ по таймауту уходит **следующему кандидату** (тот же путь, что и сетевая
 * ошибка сегодня), а не в стенку.
 */
const ME_USER_REQUEST_TIMEOUT_MS = 15_000

const getMeUserBaseUrls = () => {
  const candidates: string[] = []

  const configuredBase = getClientSideURL()
  if (configuredBase && configuredBase.startsWith('http')) {
    candidates.push(configuredBase)
  }

  // Порт — через канон разбора чисел из env (`utilities/env.ts`). Раньше стояло
  // `Number(process.env.PORT) || 3000`: отрицательное значение (например, `-1`)
  // проходило насквозь, и адрес `http://127.0.0.1:-1` был невалидным — запрос
  // `/api/users/me` падал, и страница отдавала 500 вместо редиректа гостя.
  const port = readPositiveIntEnv('PORT', 3000)
  candidates.push(`http://127.0.0.1:${port}`)

  return Array.from(new Set(candidates))
}

const requestMeUser = async (baseUrl: string, token: string | undefined) => {
  return fetchWithResponseTimeout(
    `${baseUrl}/api/users/me`,
    {
      headers: {
        Authorization: `JWT ${token || ''}`,
      },
    },
    ME_USER_REQUEST_TIMEOUT_MS,
    new Error(`Не дождались ответа /api/users/me за ${ME_USER_REQUEST_TIMEOUT_MS} мс`),
  )
}

const parseMeUserResponse = async (response: Response): Promise<{ user: User | null } | null> => {
  const contentType = response.headers.get('content-type') || ''
  const isJson = contentType.toLowerCase().includes('application/json')
  if (!isJson) {
    // Ответ, который мы выбрасываем, — **освобождаем**: непрочитанное тело
    // держит сокет занятым (в Node `fetch` — undici). Раньше здесь стоял
    // голый `return null`, и каждый «не-JSON» ответ (страница-заглушка CDN,
    // 502-страница nginx, maintenance-страница) оставлял одно занятое
    // соединение — а это **штатный отказ**, то есть утечка накапливалась
    // именно тогда, когда внешний сервис отказывал.
    //
    // Правило живёт в одном месте (`server/http/releaseResponseBody.ts`).
    // Сюда оно не дошло потому, что дефект лежит в папке `utilities/`, а обход
    // гарта смотрел только `server/`, `app/api/`, `app/yadisk-api/` и
    // `endpoints/` — то есть **область гарта не совпадала с областью дефекта**.
    await releaseResponseBody(response)
    return null
  }

  const text = await response.text()
  if (!text) return { user: null }

  try {
    const parsed = JSON.parse(text) as { user?: User | null }
    return { user: parsed.user || null }
  } catch {
    return null
  }
}

export const getMeUser = async (args?: {
  nullUserRedirect?: string
  validUserRedirect?: string
}): Promise<{
  token: string
  user: User
}> => {
  const { nullUserRedirect, validUserRedirect } = args || {}
  const cookieStore = await cookies()
  const token = cookieStore.get('payload-token')?.value

  const baseUrls = getMeUserBaseUrls()
  let meUserReq: Response | null = null
  let meUser: User | null = null
  let meUserError: unknown = null

  for (const baseUrl of baseUrls) {
    try {
      const response = await requestMeUser(baseUrl, token)
      const parsed = await parseMeUserResponse(response)
      if (!parsed) continue

      meUserReq = response
      meUser = parsed.user
      break
    } catch (error) {
      meUserError = error
      meUserReq = null
    }
  }

  if (!meUserReq) {
    throw meUserError instanceof Error ? meUserError : new Error('Cannot reach /api/users/me')
  }

  if (validUserRedirect && meUserReq.ok && meUser) {
    redirect(validUserRedirect)
  }

  if (nullUserRedirect && (!meUserReq.ok || !meUser)) {
    redirect(nullUserRedirect)
  }

  if (!meUser) {
    throw new Error('Cannot parse /api/users/me response')
  }

  // Token will exist here because if it doesn't the user will be redirected
  return {
    token: token!,
    user: meUser,
  }
}
