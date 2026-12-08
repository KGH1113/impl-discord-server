#!/usr/bin/env bash
# Activate an already loaded, verified Docker image. Called on the deployment host.
set -euo pipefail
umask 077
sha=${1:?Pass the full Git commit SHA}
expected=${2:?Pass the Docker image ID from the build}
[[ "$sha" =~ ^[a-f0-9]{40}$ && "$expected" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 2
base=$HOME/.local/share/arlo-relay
incoming=$base/releases/$sha
data=$HOME/.local/state/arlo-relay
envfile=$HOME/.config/arlo-relay/service.env
unit=arlo-relay.service
unitdir=$HOME/.config/systemd/user
exec 9>"$base/deploy.lock"
flock -w 120 9
tag=arlo-relay:$sha
image_id=$(docker image inspect "$tag" --format '{{.Id}}')
[[ "$(docker image inspect "$image_id" --format '{{index .Config.Labels "org.opencontainers.image.revision"}} {{.Os}}/{{.Architecture}}')" == "$sha linux/amd64" ]]
if [[ "$expected" != "$image_id" ]]; then
  # Classic Docker calls the image config digest its ID; containerd reports
  # the manifest digest. Verify the referenced config for the single platform.
  config_digest=$(docker image save --platform linux/amd64 "$image_id" | tar -xOf - manifest.json |
    python3 -c 'import json, sys
entries = json.load(sys.stdin)
if len(entries) != 1: sys.exit("Expected one linux/amd64 manifest")
name = entries[0]["Config"].split("/")[-1].removesuffix(".json")
print("sha256:" + name)')
  [[ "$config_digest" == "$expected" ]] || { echo 'Image digest mismatch.' >&2; exit 1; }
fi
release=$base/releases/$sha-${image_id#sha256:}
[[ "$(stat -c '%a:%u' "$envfile")" == "600:$(id -u)" ]] || { echo 'Invalid service.env ownership or mode.' >&2; exit 1; }
grep -Fxq "DATABASE_PATH=$data/relay.sqlite" "$envfile" || { echo 'Unexpected host database path; review the mount.' >&2; exit 1; }
install -d -m 700 "$data" "$base/backups"
install -d "$unitdir"
if [[ ! -d "$release" ]]; then
  candidate=$(mktemp -d "$base/releases/.prepare-XXXXXXXX")
  cp -R "$incoming/deploy" "$candidate/"
  mv -T "$candidate" "$release"
fi
cd "$release"
previous=$(readlink -e "$base/current" || true)
if [[ -e "$unitdir/$unit" && ! -f "$previous/deploy/$unit" ]]; then
  echo 'Existing unit has no matching rollback release.' >&2; exit 1
fi
compose=(docker compose -p arlo-relay --env-file runtime.env -f deploy/compose.yml)

# Compose takes a tagged image; use a tag derived from the verified image ID.
pinned=arlo-relay:img-${image_id#sha256:}
docker tag "$image_id" "$pinned"
runtime=$(printf 'RELAY_IMAGE=%s\nRELAY_UID=%s\nRELAY_GID=%s\n' "$pinned" "$(id -u)" "$(id -g)")
if [[ -f runtime.env && "$(cat runtime.env)" != "$runtime" ]]; then
  echo 'This revision already has a different immutable image.' >&2; exit 1
fi
printf '%s\n' "$runtime" > runtime.env.tmp
mv -f runtime.env.tmp runtime.env
"${compose[@]}" config --quiet
docker run --rm --network none --entrypoint bun "$image_id" -e 'import { Database } from "bun:sqlite"; import { Client } from "discord.js"; import { Elysia } from "elysia"; new Database(":memory:").close(); new Elysia(); if (!Client) process.exit(1)'

select_release() {
  local tmp
  tmp=$(mktemp -d "$base/.activate-XXXXXXXX")
  ln -s "$1" "$tmp/current"
  mv -Tf "$tmp/current" "$base/current"
  rmdir "$tmp"
}
is_ready() {
  local container
  container=$("${compose[@]}" ps --quiet relay)
  [[ -n "$container" ]] && [[ "$(docker inspect "$container" --format '{{.Image}}')" == "$image_id" ]] &&
    curl --fail --silent --max-time 2 http://127.0.0.1:4328/ready >/dev/null
}
if [[ "$previous" == "$release" ]] && systemctl --user is-active --quiet "$unit" && is_ready; then
  echo "Already ready: $sha"
  exit 0
fi

# The same bind mount serves all revisions. A backup is for manual recovery;
# automatic rollback keeps it live so it cannot discard newly received messages.
rollback() {
  local status=$?
  trap - EXIT HUP INT TERM
  set +e
  systemctl --user stop "$unit"
  if [[ -n "$previous" && -f "$previous/deploy/$unit" ]]; then
    select_release "$previous"
    install -m 644 "$previous/deploy/$unit" "$unitdir/$unit"
    systemctl --user daemon-reload
    systemctl --user start "$unit"
    if systemctl --user is-active --quiet "$unit"; then
      echo "Restarted previous release: $previous" >&2
    else
      echo "Previous release requires attention: $previous" >&2
    fi
  fi
  exit "$status"
}
if systemctl --user cat "$unit" >/dev/null 2>&1; then
  systemctl --user stop "$unit"
fi
trap rollback EXIT
trap 'exit 1' HUP INT TERM
for database in relay github-releases github-activity; do
  [[ -f "$data/$database.sqlite" ]] || continue
  backup=$(mktemp "$base/backups/$database-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX.sqlite")
  sqlite3 "$data/$database.sqlite" ".backup '$backup'"
  [[ "$(sqlite3 "$backup" 'PRAGMA quick_check')" == "ok" ]]
done
select_release "$release"
install -m 644 "deploy/$unit" "$unitdir/$unit"
systemctl --user daemon-reload
systemctl --user start "$unit"
for attempt in $(seq 1 60); do
  if is_ready; then
    systemctl --user enable "$unit"
    trap - EXIT HUP INT TERM
    echo "Ready: $sha $image_id"
    exit 0
  fi
  sleep 1
done
echo 'Discord gateway or HTTP server did not become ready in time.' >&2
exit 1
