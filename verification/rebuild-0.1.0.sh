#!/usr/bin/env bash
# Reproduce the registry tarball from the public checkout. Run from a fresh scratch directory.
# Requires Git, Python 3, curl, Docker and the Node 24.24.0 image below, already pulled locally.
set -euo pipefail
umask 022
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
node_image=${NODE_IMAGE:-node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202}
commit=49a48d31ad31b6e704af1391677faed4cd6428f1
git clone -q --no-tags --no-checkout https://github.com/cooldk/kunavo-mcp.git public
mkdir -p src/node_modules src/dist deps
git -C public archive "$commit" -- package.json package-lock.json tsconfig.json tsconfig.build.json LICENSE README.md server.json src | tar -xf - -C src
cp src/package*.json deps/
curl -fsSL --proto '=https' https://registry.npmjs.org/kunavo-mcp/0.1.0 -o manifest.json
curl -fsSL --proto '=https' https://registry.npmjs.org/kunavo-mcp/-/kunavo-mcp-0.1.0.tgz -o registry.tgz
python3 -I - <<'PY'
import json,hashlib,base64,pathlib
from urllib.parse import urlsplit
blob=pathlib.Path('registry.tgz').read_bytes()
info=json.load(open('manifest.json'))
assert info['name']=='kunavo-mcp' and info['version']=='0.1.0'
assert 'sha512-'+base64.b64encode(hashlib.sha512(blob).digest()).decode()==info['dist']['integrity']
assert hashlib.sha256(blob).hexdigest()=='5ea5d6b6f68860452cfd99ec08810679ad924afe84204f11bbd43780e0a336a9'
assert all(urlsplit(p['resolved']).hostname=='registry.npmjs.org' for p in json.load(open('src/package-lock.json'))['packages'].values() if p.get('resolved'))
PY
base=(docker run --rm --pull=never --cap-drop ALL --security-opt no-new-privileges --pids-limit 90 --memory 900m -w /project -e HOME=/tmp)
"${base[@]}" -v "$PWD/deps:/project" "$node_image" sh -ceu '
  test "$(node --version)" = "v24.24.0"
  test "$(npm --version)" = "11.21.3"
  npm ci --ignore-scripts --no-audit --no-fund
'
for round in 1 2; do
  stage="$PWD/stage$round"
  mkdir -p "$stage/dist" "$PWD/out$round"
  cp src/{package.json,README.md,LICENSE,server.json} "$stage/"
  "${base[@]}" --network none --read-only -v "$PWD/src:/project:ro" -v "$PWD/deps/node_modules:/project/node_modules:ro" -v "$stage/dist:/project/dist" "$node_image" sh -ceu '
    node node_modules/typescript/bin/tsc --version
    node node_modules/typescript/bin/tsc -p tsconfig.build.json
  '
  chmod 0644 "$stage"/*.json "$stage"/README.md "$stage"/LICENSE "$stage"/dist/*
  chmod 0755 "$stage/dist/index.js"
  "${base[@]}" --network none --read-only --tmpfs /tmp -v "$stage:/project:ro" -v "$PWD/out$round:/out" "$node_image" npm pack --ignore-scripts --pack-destination /out --silent
  cmp registry.tgz "out$round/kunavo-mcp-0.1.0.tgz"
done
echo "Both archives match the registry tarball exactly."
