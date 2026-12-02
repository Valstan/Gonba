import configPromise from '@payload-config'
import { getPayload, type Payload } from 'payload'

import { summarizeVkSyncHealth, type VkSyncHealth } from '@/server/integrations/vk-sync-health'
import { readPositiveIntEnv } from '@/utilities/env'

// Таймаут health-check — через канон разбора чисел из env (`utilities/env.ts`).
// Раньше стояло `Number(process.env.HEALTHCHECK_TIMEOUT_MS || 3000)`: это разбор
// строки, а не проверка числа. Мусор в переменной давал `NaN`, а `setTimeout`
// с `NaN` срабатывает через 1 мс (замер: `TimeoutNaNWarning`, «Timeout duration
// was set to 1») — то есть health-check **успевал отвалиться по таймауту
// раньше, чем база отвечала**, и прод отдавал 503 при живом проде. Дефолт
// теперь — при мусоре в env, **и** в лог уходит предупреждение.
const HEALTH_TIMEOUT_MS = readPositiveIntEnv('HEALTHCHECK_TIMEOUT_MS', 3000)

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Healthcheck timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    // Таймер снимаем в любом случае. Раньше он оставался висеть до срабатывания:
    // каждый вызов /api/health (а его зовёт внешний мониторинг) оставлял после
    // себя таймер на timeoutMs — под потоком запросов это десятки висящих таймеров
    // в одном процессе. Результат гонки не меняется, меняется только уборка.
    if (timer) clearTimeout(timer)
  }
}

/**
 * VK auto-sync health — informational, НЕ влияет на HTTP-статус /api/health.
 * Liveness и deploy-smoke ждут 200; провал VK не должен ронять health (иначе
 * протухший токен = рестарт-петля / красный деплой). Внешний мониторинг алертит
 * по полю `.vkSync.healthy === false`. Любая ошибка/таймаут → healthy:null.
 */
const computeVkSyncHealth = async (
  payload: Payload,
): Promise<VkSyncHealth | { healthy: null; error: string }> => {
  try {
    const res = await withTimeout(
      payload.find({
        collection: 'vk-auto-sync',
        overrideAccess: true,
        depth: 0,
        limit: 100,
        where: { isEnabled: { equals: true } },
      }),
      HEALTH_TIMEOUT_MS,
    )
    return summarizeVkSyncHealth(res.docs, Date.now())
  } catch (error) {
    return { healthy: null, error: error instanceof Error ? error.message : 'vkSync check failed' }
  }
}

export async function GET() {
  const startedAt = Date.now()

  try {
    const payload = await withTimeout(getPayload({ config: configPromise }), HEALTH_TIMEOUT_MS)

    await withTimeout(
      payload.count({
        collection: 'users',
        overrideAccess: true,
      }),
      HEALTH_TIMEOUT_MS,
    )

    const vkSync = await computeVkSyncHealth(payload)

    return Response.json({
      ok: true,
      status: 'healthy',
      uptimeSeconds: Math.floor(process.uptime()),
      responseMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
      vkSync,
    })
  } catch (error) {
    return Response.json(
      {
        ok: false,
        status: 'unhealthy',
        responseMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
        error: error instanceof Error ? error.message : 'Unknown healthcheck error',
      },
      { status: 503 },
    )
  }
}
