#!/bin/sh
# 把这台 Mac（或 Linux）接到 DSH-projects。不带代码时，装完在页面「助理设置 → 电脑」里点「同意」；带代码（DSH_CODE）时直接接上。
set -eu
BASE="__BASE__"
NODE_VERSION="__NODE__"
DIR="${DSH_COMPUTER_HOME:-$HOME/.dsh-computer}"
mkdir -p "$DIR/app"; chmod 700 "$DIR"
good() { [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0])>=20?0:1)' >/dev/null 2>&1; }
best() { good "$1" && "$1" -e 'process.exit(typeof require("zlib").zstdDecompressSync==="function"?0:1)' >/dev/null 2>&1; }
NODE=""
for n in "$DIR/node/bin/node" "$(command -v node 2>/dev/null || true)" "$HOME/.local/node24/bin/node" "$HOME/.local/node/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if [ -n "$n" ] && best "$n"; then NODE="$n"; break; fi
done
[ -n "$NODE" ] || for n in "$DIR/node/bin/node" "$(command -v node 2>/dev/null || true)" "$HOME/.local/node24/bin/node" "$HOME/.local/node/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if [ -n "$n" ] && good "$n"; then NODE="$n"; break; fi
done
if [ -z "$NODE" ]; then
  case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) echo "不支持这个系统"; exit 1 ;; esac
  case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=x64 ;; *) echo "不支持这个处理器"; exit 1 ;; esac
  NAME="node-$NODE_VERSION-$OS-$ARCH"
  echo "正在下载 Node（运行它需要）……"
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  ok=""
  for site in https://nodejs.org/dist https://registry.npmmirror.com/-/binary/node; do
    if curl -fsSL --connect-timeout 15 --max-time 600 "$site/$NODE_VERSION/$NAME.tar.gz" -o "$TMP/node.tgz" && curl -fsSL --connect-timeout 15 --max-time 60 "$site/$NODE_VERSION/SHASUMS256.txt" -o "$TMP/sums"; then ok=1; break; fi
  done
  [ -n "$ok" ] || { echo "Node 下载失败，检查网络后再跑一次这条命令。"; exit 1; }
  WANT="$(grep " $NAME.tar.gz\$" "$TMP/sums" | cut -d' ' -f1)"
  if command -v shasum >/dev/null 2>&1; then GOT="$(shasum -a 256 "$TMP/node.tgz" | cut -d' ' -f1)"; else GOT="$(sha256sum "$TMP/node.tgz" | cut -d' ' -f1)"; fi
  [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { echo "下载的 Node 校验不对，没有继续。"; exit 1; }
  rm -rf "$DIR/node"; mkdir -p "$DIR/node"
  tar -xzf "$TMP/node.tgz" -C "$DIR/node" --strip-components=1
  NODE="$DIR/node/bin/node"
fi
BASE="$BASE" DIR="$DIR" "$NODE" --input-type=module -e '
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
const { BASE, DIR } = process.env, app = DIR + "/app/", sum = bytes => createHash("sha256").update(bytes).digest("hex")
const get = path => execFileSync("curl", ["-fsSL", "--connect-timeout", "15", "--max-time", "60", "--retry", "3", BASE + path], { maxBuffer: 16 * 1024 * 1024 })
const { files } = JSON.parse(get("/computer/program.json").toString("utf8"))
for (const { name, sha256 } of files) {
  if (!/^[a-z]+\.mjs$/.test(name)) throw new Error("文件名不对")
  const bytes = get("/computer/program/" + name)
  if (sum(bytes) !== sha256) throw new Error(name + " 校验不对")
  writeFileSync(app + name + ".new", bytes)
}
// 都下载好、校验过了才换。换下来的旧文件另存一份，有人在这台电脑上改过也不会丢。
const old = DIR + "/old-" + new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")
for (const { name, sha256 } of files) {
  if (existsSync(app + name) && sum(readFileSync(app + name)) !== sha256) { mkdirSync(old, { recursive: true }); copyFileSync(app + name, old + "/" + name) }
  renameSync(app + name + ".new", app + name)
}
if (existsSync(old)) console.log("换成了新版，旧文件存在 " + old)
'
DSH_COMPUTER_HOME="$DIR" DSH_CODE="${DSH_CODE:-}" exec "$NODE" "$DIR/app/main.mjs" install --base "$BASE"
