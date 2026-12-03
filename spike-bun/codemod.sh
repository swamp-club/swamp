#!/usr/bin/env bash
# Mechanical Deno -> node:/Bun codemod. Rules:
#  1. "npm:pkg@ver[/sub]" -> "pkg[/sub]"   (bare specifiers resolved from node_modules/package.json)
#  2. Deno.env.get(X)     -> process.env[X]
#  3. drop `// deno-*` pragma comments is NOT done (harmless)
set -euo pipefail
src=$1; dst=$2
rm -rf "$dst"; cp -r "$src" "$dst"
find "$dst" -name '*.ts' -print0 | xargs -0 sed -i -E \
  -e 's#"npm:(@[^/"]+/[^@"/]+)@[^/"]+#"\1#g' \
  -e 's#"npm:([^@/"]+)@[^/"]+#"\1#g' \
  -e 's#Deno\.env\.get\(([^)]*)\)#process.env[\1]#g'
