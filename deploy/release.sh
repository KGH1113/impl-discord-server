#!/usr/bin/env bash
# Deploy a committed revision manually over an SSH alias to the origin host.
set -euo pipefail
cd "$(dirname "$0")/.."
host=${DEPLOY_HOST:?Set DEPLOY_HOST to the deployment host SSH alias}
sha=$(git rev-parse --verify "${1:-HEAD}^{commit}")
[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || exit 2
remote=".local/share/arlo-relay/releases/$sha"
ssh "$host" "mkdir -p '$remote'"
git archive --format=tar "$sha" Dockerfile .dockerignore package.json bun.lock src deploy |
  ssh "$host" "tar --skip-old-files -xf - -C '$remote'"
ssh "$host" bash -s -- "$sha" <<'REMOTE'
set -euo pipefail
sha=$1
cd "$HOME/.local/share/arlo-relay/releases/$sha"
tag=arlo-relay:$sha
docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$sha" -t "$tag" .
image_id=$(docker image inspect --format '{{.Id}}' "$tag")
bash deploy/activate.sh "$sha" "$image_id"
REMOTE
