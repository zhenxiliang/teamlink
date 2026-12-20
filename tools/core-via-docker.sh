#!/bin/sh
# Optional test runner on an ARM Mac. Set TEAMLINK_RATTLE_IMAGE to an existing
# Linux image ID. Only the compiled ELF is mounted; no repository or home.
set -eu
core=$(cd "$(dirname "$0")/.." && pwd)/bin/native/linux-x64/teamlink-core
: "${TEAMLINK_RATTLE_IMAGE:?specify a local amd64 image ID}"
test -x "$core"
exec docker run --rm -i --init --platform linux/amd64 --pull never \
  --network none --read-only --user 65534:65534 \
  --security-opt no-new-privileges --cap-drop ALL --pids-limit 16 --memory 512m \
  --mount "type=bind,source=$core,target=/teamlink-core,readonly" \
  --entrypoint /teamlink-core "$TEAMLINK_RATTLE_IMAGE"
