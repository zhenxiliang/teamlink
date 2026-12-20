#!/usr/bin/env bash
# Project-local, explicit build preparation for CI or a Linux x86-64 builder.
# Nothing is installed in the system. Running a distributed app does not use it.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)-$(uname -m)" == Linux-x86_64 ]] || { echo '需要 Linux x86-64' >&2; exit 2; }
root=build/rattle-linux
rev=3237c1496bb7566637d2bacf51c67d8c984d4e56
archive=fcec0b030477421eee3fcfed62a8ffec79705e6d007699c8fb0bc8937a4d7d55
compiler=f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0
url=https://github.com/Abreto/rattle-prebuilt/releases/download/build-3237c1496/rattle-3237c1496-x86_64-linux.tar.zst

check() {
  local dir=$1
  [[ -x "$dir/rattle" && -f "$dir/sources/rattle/library/std/src/lib.rt" ]] || { echo '先运行 tools/prepare-linux.sh --prepare' >&2; exit 2; }
  echo "$compiler  $dir/rattle" | sha256sum -c -
  [[ "$(git -C "$dir/sources" rev-parse HEAD)" == "$rev" ]]
  [[ -z "$(git -C "$dir/sources" status --porcelain -- rattle/library rattle/LICENSE rattle/NOTICE)" ]]
}
case "${1:-}" in
  --check) check "$root"; exit ;;
  --prepare) ;;
  *) echo 'tools/prepare-linux.sh --prepare | --check' >&2; exit 2 ;;
esac
if [[ -e $root ]]; then check "$root"; exit; fi
mkdir -p build
stage=$(mktemp -d build/linux.XXXXXX)
trap 'rm -rf "$stage"' EXIT
git init -q "$stage/sources"
git -C "$stage/sources" remote add origin https://github.com/anthropics/rattle.git
git -C "$stage/sources" sparse-checkout set rattle/library
git -C "$stage/sources" fetch -q --depth=1 --no-tags --filter=blob:none origin "$rev"
git -C "$stage/sources" checkout -q --detach "$rev"
curl -fsSL --proto '=https' --proto-redir '=https' --max-time 600 --retry 2 -o "$stage/compiler.tar.zst" "$url"
echo "$archive  $stage/compiler.tar.zst" | sha256sum -c -
tar --zstd -xf "$stage/compiler.tar.zst" -C "$stage" rattle notices BUILD-INFO.txt
check "$stage"
mv -T "$stage" "$root"
