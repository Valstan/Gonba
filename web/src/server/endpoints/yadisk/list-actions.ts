import configPromise from '@payload-config'
import { getPayload } from 'payload'

import {
  copyYandexResource,
  createYandexFolder,
  deleteYandexResource,
  ensureYandexPath,
  cleanupYandexTrash,
  getYandexErrorFromResponse,
  listYandexDisk,
  moveYandexResource,
  normalizeApiPath,
  resolveDiskPath,
  yandexDiskErrorResponse,
  YandexDiskError,
} from '@/server/integrations/yandex-disk'
import { requireAdmin } from '@/server/auth/requireAdmin'
import { yandexTrashRetentionDays } from '@/server/integrations/yandex-disk-config'
import { readBoolean } from '@/utilities/booleans'
import {
  folderPrefix,
  getParentPath,
  isPathUnderFolder,
  movePathBetweenFolders,
  normalizeDiskPath,
} from '@/utilities/diskPaths'
import { readJsonObject } from '@/utilities/requestBody'

const sanitizeName = (name: string) => name.replaceAll('/', '').trim()

const splitName = (name: string) => {
  const idx = name.lastIndexOf('.')
  if (idx <= 0) return { base: name, ext: '' }
  return { base: name.slice(0, idx), ext: name.slice(idx) }
}

const updateMediaPathsForMove = async (from: string, to: string, isDir: boolean) => {
  const payload = await getPayload({ config: configPromise })
  const limit = 100

  // Пути — в том виде, в котором они лежат в БД: с ведущим слэшем и без
  // хвостового (`media.yandexPath` приходит от самого Диска в таком виде).
  const fromRoot = normalizeDiskPath(from)
  const toRoot = normalizeDiskPath(to)

  // SQL-фильтр — СУПЕРСЕТ нужного множества: `contains` ищет вхождение
  // подстроки в любом месте пути, а точность даёт проверка `isPathUnderFolder`
  // ниже (она сравнивает по границе «/»).
  //
  // Раньше здесь стоял `like: ${from}/`. У Payload `like` по ТЕКСТОВОМУ полю —
  // это не «начинается с», а «содержит каждое пробельное слово»:
  // `ILIKE '%/Мои%' AND ILIKE '%фото/%'` (см.
  // `@payloadcms/drizzle/dist/queries/parseParams.js`). Для пути с пробелом
  // отбор разъезжался: в выборку попадали чужие файлы, а нужные могли не
  // попасть. `contains` — это одно `ILIKE '%значение%'` целиком, без разбиения
  // по словам. Для пути без пробелов `like` и `contains` совпадали — то есть
  // разница была ровно в пробелах.
  const where = isDir
    ? {
        yandexPath: {
          contains: folderPrefix(fromRoot),
        },
      }
    : {
        yandexPath: {
          equals: fromRoot,
        },
      }

  // СНАЧАЛА собираем, ПОТОМ меняем.
  //
  // `payload.find` по страницам — это OFFSET: `offset = (page - 1) * limit`
  // (см. `@payloadcms/drizzle/dist/find/findMany.js`), а `totalPages` считается
  // отдельным `countDistinct` по той же выборке. Обновляя `yandexPath`, мы
  // меняем поле, по которому построен `where`, — обновлённые записи выпадают
  // из выборки, и следующий OFFSET-шаг пропускает записи, которые мы ещё не
  // посмотрели (а `totalPages` тем временем уменьшается, и цикл может
  // закончиться раньше времени).
  //
  // Итог был не косметическим: после переноса папки часть медиатеки оставалась
  // со старым `yandexPath` → битые превью через `/api/media/file/[id]`.
  //
  // Поэтому обход идёт по НЕИЗМЕНЯЕМОЙ выборке, а правка — отдельным шагом.
  const targets: Array<{ id: number; nextPath: string }> = []
  let page = 1

  while (true) {
    const result = await payload.find({
      collection: 'media',
      depth: 0,
      limit,
      page,
      where,
    })

    if (!result.docs.length) break

    for (const doc of result.docs) {
      const currentPath = typeof doc.yandexPath === 'string' ? doc.yandexPath : ''
      if (!currentPath) continue
      if (isDir && !isPathUnderFolder(currentPath, fromRoot)) continue
      const nextPath = isDir
        ? movePathBetweenFolders(currentPath, fromRoot, toRoot)
        : toRoot
      if (nextPath === currentPath) continue
      targets.push({ id: doc.id, nextPath })
    }

    const currentPage = Number(result.page || page || 1)
    const totalPages = Number(result.totalPages || 1)
    if (currentPage >= totalPages) break
    page += 1
  }

  for (const target of targets) {
    await payload.update({
      collection: 'media',
      id: target.id,
      data: {
        yandexPath: target.nextPath,
        yandexCheckedAt: null,
      },
      overrideAccess: true,
    })
  }
}

export async function handleYadiskGet(request: Request) {
  const auth = await requireAdmin(request)
  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }

  const { searchParams } = new URL(request.url)
  const targetPath = normalizeApiPath(searchParams.get('path') || '/')

  try {
    if (targetPath === '/.trash') {
      // Срок хранения корзины — общее правило (`yandex-disk-config`).
      // Раньше здесь стоял литерал `10`, и настройка оператора
      // `YANDEX_TRASH_RETENTION_DAYS` на этом маршруте **молча игнорировалась**:
      // фоновый таймер чистил корзину по настройке, а открытие корзины в
      // «Менеджере Яндекс.Диска» — по десяти дням, то есть админский маршрут
      // уничтожал файлы раньше, чем оператор настроил.
      await cleanupYandexTrash('/.trash', yandexTrashRetentionDays())
    }

    const data = await listYandexDisk(targetPath)
    return Response.json({ data, path: targetPath })
  } catch (error) {
    // Собственная ветка 404/409 (создать путь на Диске и повторить) — до общей
    // разбора отказа; общий разбор — `yandexDiskErrorResponse`.
    if (error instanceof YandexDiskError) {
      const code = getYandexErrorFromResponse(error)
      if (error.status === 404 || error.status === 409) {
        if (!code || code === 'DiskPathDoesntExistsError') {
          await ensureYandexPath(targetPath)
          const data = await listYandexDisk(targetPath)
          return Response.json({ data, path: targetPath })
        }
      }
    }

    return yandexDiskErrorResponse(error)
  }
}

export async function handleYadiskPost(request: Request) {
  const auth = await requireAdmin(request)
  if (!auth.authorized) {
    return Response.json({ error: auth.message }, { status: auth.status })
  }

  // Разбор тела — через общий `readJsonObject`: битое тело это «край», а не сбой,
  // и он обязан давать 400, а не 500. Раньше разбор стоял ВНЕ try/catch, и
  // оборванный запрос ронял маршрут в 500 — ровно то, что в #365 починили на
  // `/api/bookings` и на `/api/ugc/*` (см. `utilities/requestBody.ts`).
  const raw = await readJsonObject(request)
  if (!raw) {
    return Response.json({ error: 'Некорректное тело запроса' }, { status: 400 })
  }
  const body = raw as Record<string, string | boolean | number>
  const action = typeof body.action === 'string' ? body.action : ''

  // Пути и имена — только строки. Раньше сюда шло `String(body.path || '/')`, и
  // не-строка (например, объект) превращалась в «[object Object]» — такой путь
  // уходил на Диск как настоящее имя: `create-folder` создавал папку
  // «[object Object]», а `delete`/`move` целились в несуществующий путь.
  // Теперь не-строка — это «пути нет», и действие уходит в 400.
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')

  try {
    switch (action) {
      case 'create-folder': {
        const basePath = normalizeApiPath(str(body.path) || '/')
        const name = sanitizeName(str(body.name))
        if (!name) return Response.json({ error: 'Требуется имя папки' }, { status: 400 })
        await ensureYandexPath(basePath)
        const fullPath = basePath === '/' ? `/${name}` : `${basePath}/${name}`
        await createYandexFolder(fullPath)
        return Response.json({ ok: true })
      }
      case 'delete': {
        const target = body.path ? normalizeApiPath(str(body.path)) : ''
        if (!target) return Response.json({ error: 'Требуется путь' }, { status: 400 })
        await deleteYandexResource(target)
        return Response.json({ ok: true })
      }
      case 'move': {
        const from = body.from ? normalizeApiPath(str(body.from)) : ''
        const to = body.to ? normalizeApiPath(str(body.to)) : ''
        if (!from || !to) {
          return Response.json({ error: 'Требуются пути откуда и куда' }, { status: 400 })
        }
        const parent = getParentPath(to)
        await ensureYandexPath(parent)
        await moveYandexResource(from, to)
        // Флаги — общий разбор (`readBoolean`): раньше здесь стояла инлайновая
        // проверка, а в `app/yadisk-api/sync/route.ts` — локальный `toBool` с тем
        // же набором значений. Правило «что считается правдой» живёт в одном
        // месте — иначе копии разъезжаются при правке любой из них.
        const syncMedia = readBoolean(body.syncMedia)
        const isDir = readBoolean(body.isDir)
        if (syncMedia) {
          await updateMediaPathsForMove(from, to, isDir)
        }
        return Response.json({ ok: true })
      }
      case 'copy': {
        const from = body.from ? normalizeApiPath(str(body.from)) : ''
        const to = body.to ? normalizeApiPath(str(body.to)) : ''
        if (!from || !to) {
          return Response.json({ error: 'Требуются пути откуда и куда' }, { status: 400 })
        }
        const parent = getParentPath(to)
        await ensureYandexPath(parent)
        await copyYandexResource(from, to)
        return Response.json({ ok: true })
      }
      case 'rename': {
        const from = body.path ? normalizeApiPath(str(body.path)) : ''
        const newNameRaw = sanitizeName(str(body.newName))
        if (!from || !newNameRaw) {
          return Response.json({ error: 'Требуются путь и новое имя' }, { status: 400 })
        }
        const parent = getParentPath(from)
        const { ext } = splitName(from.split('/').pop() || '')
        let newName = newNameRaw
        if (ext && !newNameRaw.endsWith(ext)) {
          const { base } = splitName(newNameRaw)
          newName = `${base}${ext}`
        }
        const to = parent === '/' ? `/${newName}` : `${parent}/${newName}`
        await moveYandexResource(from, to)
        return Response.json({ ok: true, to })
      }
      case 'resolve': {
        const targetPath = normalizeApiPath(str(body.path) || '/')
        return Response.json({ fullPath: resolveDiskPath(targetPath) })
      }
      default:
        return Response.json({ error: 'Неизвестное действие' }, { status: 400 })
    }
  } catch (error) {
    // Разбор отказа Диска в JSON — общий (`yandexDiskErrorResponse`).
    return yandexDiskErrorResponse(error)
  }
}
