/**
 * Простая проверка «это обычный объект».
 *
 * **Про `null`.** В JS `typeof null === 'object'`, поэтому проверка обязана
 * отсекать `null` отдельно. Без этого `deepMerge(target, null)` доходил до
 * `Object.keys(null)` и ронял вызывающий код на ровном месте.
 *
 * Файл раньше стоял под `@ts-nocheck` — из-за него компилятор не видел и этого
 * дефекта, и всех остальных в модуле. Типы восстановлены, `ts-nocheck` снят.
 */
function isObject(item: unknown): item is Record<string, unknown> {
  return typeof item === 'object' && item !== null && !Array.isArray(item)
}

/** Рекурсивное слияние. Внутреннее — публичная обёртка ниже держит типы. */
function mergeValues(target: unknown, source: unknown): unknown {
  const output = { ...(target as object) } as Record<string, unknown>

  if (isObject(target) && isObject(source)) {
    for (const key of Object.keys(source)) {
      const sourceValue = source[key]
      if (isObject(sourceValue)) {
        if (!(key in target)) {
          output[key] = sourceValue
        } else {
          output[key] = mergeValues((target as Record<string, unknown>)[key], sourceValue)
        }
      } else {
        output[key] = sourceValue
      }
    }
  }

  return output
}

/**
 * Deep merge two objects.
 * @param target
 * @param source
 */
export default function deepMerge<T extends object>(target: T, source: unknown): T {
  return mergeValues(target, source) as T
}
