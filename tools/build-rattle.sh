#!/bin/sh
# Rattle 3237c1496 (Anthropic). No downloads, installs, Bazel cache or Rust compiler.
set -eu
cd "$(dirname "$0")/.."
: "${RATTLE_ROOT:?point RATTLE_ROOT at the rattle/ directory containing library/}"
cc=${RATTLE_COMPILER:-"$RATTLE_ROOT/build/rattle"}
lib=$RATTLE_ROOT/library
out=${TEAMLINK_OUTPUT:-bin/native/linux-x64/teamlink-core}
[ -f "$lib/std/src/lib.rt" ] && [ -x "$cc" ] || { echo "missing Rattle compiler or library sources" >&2; exit 2; }
mkdir -p "$(dirname "$out")"
tmp="$out.tmp.$$"
trap 'rm -f "$tmp"' EXIT
"$cc" build --unproved --threads "${RATTLE_THREADS:-4}" --crate-name teamlink "$@" --output "$tmp" \
    --library-crates core,os,access,heap,global,alloc,std \
    "core=$lib/core/src/lib.rt" \
    "os=$lib/os/src/lib.rt,core" \
    "access=$lib/access/src/lib.rt,core,os" \
    "heap=$lib/heap/src/lib.rt,core,os,access" \
    "global=$lib/global/src/lib.rt,core" \
    "alloc=$lib/alloc/src/lib.rt,core,global" \
    "std=$lib/std/src/lib.rt,core,os,access,heap,global,alloc" \
    teamlink=rattle/src/main.rt,core,std
chmod +x "$tmp"
mv "$tmp" "$out"
