import { readPositiveInt } from '@/utilities/numbers'

/**
 * id записи очереди импорта VK — **одно правило на оба маршрута очереди**
 * (`/api/vk-import/queue/[id]/publish` и `/api/vk-import/queue/[id]/discard`).
 *
 * **Почему не в каждом маршруте своя проверка.** Раньше в обоих маршрутах стояла
 * копия одного и того же гварда:
 *
 * ```ts
 * const queueId = Number(id)
 * if (!Number.isFinite(queueId) || queueId <= 0) { … 400 … }
 * ```
 *
 * `Number.isFinite` — это **не проверка числа**: `Number.isFinite(1.5)` — истина.
 * То есть дробный сегмент пути (`/publish/1.5`) гвард пропускал, и id доезжал до
 * БД: `where "vk_import_queue"."id" = $1` по колонке `serial` (`integer`) →
 * Postgres отвечает «неверный синтаксис для типа integer: "1.5"» (замер
 * 04.12, код `22P02`) → **500 вместо 400**. Две копии одного правила — значит
 * правило могло разъехаться в любой из них; теперь оно одно.
 *
 * **Канон.** id — положительное целое, разбирается общей функцией
 * `readPositiveInt` («число или числовая строка — это id, остальное — нет»).
 * Числовая строка принимается, как и раньше (маршрут и раньше принимал «12»),
 * дробное, ноль, отрицательное и не-число — 400 с прежним текстом
 * «Invalid queue id».
 */
export const readQueueId = (raw: string | undefined): number | null => readPositiveInt(raw)
