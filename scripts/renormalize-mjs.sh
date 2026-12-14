#!/usr/bin/env bash
# renormalize-mjs.sh — пере-выкладка .mjs в LF на машине, где чекаут даёт CRLF.
#
# ЗАЧЕМ. Правило `*.mjs text eol=lf` в .gitattributes действует на выкладку, но
# уже лежащие на диске файлы остаются CRLF, пока их не переписать. CRLF в .mjs
# ломает две вещи:
#   1) импорт такого файла в vitest — трансформ не срезает shebang у файла с
#      CRLF → «SyntaxError: Invalid or unexpected token» (падал инт-тест
#      web/tests/int/merge-env-from-vault.int.spec.ts);
#   2) прямой запуск — shebang `#!/usr/bin/env node` превращается в `node\r` →
#      «env: 'node\r': No such file or directory».
#
# ЧТО ДЕЛАЕТ. Переписывает каждый отслеживаемый .mjs содержимым ИНДЕКСА (блоб
# уже LF — `git ls-files --eol` показывает `i/lf`), снимая CR. Индекс при этом
# не меняется, `git status` остаётся чистым: на диск кладётся ровно то, что в
# репозитории. Незакоммиченные правки в этих файлах скрипт **не трогает — отказывает**
# (см. проверку ниже): пере-выкладка съела бы чужую работу молча.
#
# Usage: bash scripts/renormalize-mjs.sh

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if ! grep -qxF '*.mjs text eol=lf' .gitattributes; then
  echo "❌ В .gitattributes нет правила '*.mjs text eol=lf' — пере-выкладывать нечего (правило не влито)." >&2
  exit 1
fi

# Незакоммиченные правки в .mjs будут затёрты (файл переписывается содержимым
# индекса) — лучше отказать, чем тихо съесть чужую работу.
dirty=$(git ls-files -m -- '*.mjs')
if [ -n "${dirty}" ]; then
  echo "❌ Есть незакоммиченные правки в .mjs — пере-выкладка их затёрла бы:" >&2
  echo "${dirty}" | sed 's/^/   /' >&2
  echo "   Сначала закоммить или отмени их (git stash / git restore), потом повтори." >&2
  exit 1
fi

count=0
while IFS= read -r -d '' file; do
  git cat-file blob ":${file}" | tr -d '\r' > "${file}"
  # Пере-выкладка меняет размер файла, а в индексе лежит старый stat-кэш —
  # без этого `git status` показывает .mjs как изменённые (содержимое-то то же).
  # `--renormalize` перечитывает файл по текущим атрибутам и обновляет stat-кэш.
  git add --renormalize -- "${file}"
  count=$((count + 1))
done < <(git ls-files -z -- '*.mjs')

echo "✅ Пере-выложено .mjs: ${count}"
git ls-files --eol -- '*.mjs'
