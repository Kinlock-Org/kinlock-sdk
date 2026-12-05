#!/bin/sh
# If REGISTRY_GIT_URL is set, clone the public registry and point REGISTRY_DIR at
# REGISTRY_SUBDIR inside it (e.g. "fixtures" on testnet). Registry changes apply on restart.
set -eu
if [ -n "${REGISTRY_GIT_URL:-}" ]; then
  # Pin the clone: the registry's default-branch tip can change (force-push or a
  # compromised branch), and that would silently change what the production API shows.
  # REGISTRY_GIT_REF must be the full commit sha; the clone is checked against it.
  : "${REGISTRY_GIT_REF:?set REGISTRY_GIT_REF to the registry commit sha to join}"
  case "$REGISTRY_GIT_REF" in
    *[!0-9a-f]* | "") echo "registry: REGISTRY_GIT_REF must be a lowercase commit sha" >&2; exit 1 ;;
  esac
  [ ${#REGISTRY_GIT_REF} -eq 40 ] || { echo "registry: REGISTRY_GIT_REF must be 40 hex chars" >&2; exit 1; }
  rm -rf /tmp/registry
  git clone --quiet "$REGISTRY_GIT_URL" /tmp/registry
  git -C /tmp/registry checkout --quiet --detach "$REGISTRY_GIT_REF"
  head_sha="$(git -C /tmp/registry rev-parse HEAD)"
  [ "$head_sha" = "$REGISTRY_GIT_REF" ] || { echo "registry: checkout $head_sha != $REGISTRY_GIT_REF" >&2; exit 1; }
  REGISTRY_DIR="/tmp/registry/${REGISTRY_SUBDIR:-.}"
  export REGISTRY_DIR
  echo "registry: $head_sha -> $REGISTRY_DIR"
fi
exec "$@"
