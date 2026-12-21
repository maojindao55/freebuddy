#!/usr/bin/env bash
# freebuddy-relay-deploy.sh - root-side deployer for the M4 Relay stack.
#
# It is installed root-owned on the cloud host as
#   /opt/freebuddy-m4/freebuddy-relay-deploy.sh
# and invoked WITHOUT arguments by the unprivileged deploy account:
#   sudo -n /opt/freebuddy-m4/freebuddy-relay-deploy.sh
#
# All inputs arrive through the bundle the deploy account staged beforehand at
# $RELAY_BUNDLE (default /home/freebuddy-deploy/relay-deploy/bundle.tar):
#   manifest         KEY=VALUE lines: RELAY_SHA, RELAY_IMAGE, optional RELAY_DOMAIN,
#                    RELAY_SOURCE and RELAY_DRY_RUN
#   image.tar.gz     `docker save <image> | gzip`
#   trusted.sha256   sha256 lines for freebuddy-relay-deploy.sh, deploy/compose.yaml
#                    and deploy/compose.m4.yaml. Checked as root before any change,
#                    because /opt/freebuddy-m4 stays mode 0700.
#
# Trusted host assets are root-owned and are never shipped in the bundle:
#   $RELAY_DEPLOY_ROOT/freebuddy-relay-deploy.sh          this script
#   $RELAY_DEPLOY_ROOT/deploy/compose.yaml                copied from the repository
#   $RELAY_DEPLOY_ROOT/deploy/compose.m4.yaml             copied from the repository
#   $RELAY_DEPLOY_ROOT/deploy/Caddyfile                   host-specific (domain ownership
#                                                        proofs, ICP landing page); never
#                                                        written by this script
#
# The host is shared with unrelated containers. Only the `relay` service of the
# compose project is ever recreated (`--no-deps`); caddy and every other
# container are left untouched. Secrets stay inside $RELAY_ENV_FILE: the script
# rewrites exactly one non-secret line (RELAY_IMAGE) and never prints the file.
#
# Exit codes: 0 success / 1 unexpected / 2 preflight refused (nothing changed) /
#             3 deployed then rolled back / 4 failed with new migrations (left running).
set -euo pipefail
umask 077

RELAY_DEPLOY_ROOT="${RELAY_DEPLOY_ROOT:-/opt/freebuddy-m4}"
RELAY_BUNDLE="${RELAY_BUNDLE:-/home/freebuddy-deploy/relay-deploy/bundle.tar}"
RELAY_ENV_FILE="${RELAY_ENV_FILE:-/etc/freebuddy/remote-relay-m4.env}"
RELAY_ENV_FILE_OWNER="${RELAY_ENV_FILE_OWNER:-root}"
RELAY_DATA_DIR="${RELAY_DATA_DIR:-}"
RELAY_BACKUP_DIR="${RELAY_BACKUP_DIR:-/var/backups/freebuddy}"
RELAY_PROJECT="${RELAY_PROJECT:-freebuddy-remote-relay-m4}"
RELAY_IMAGE_REPO="${RELAY_IMAGE_REPO:-freebuddy/remote-relay}"
RELAY_IMAGE_PREFIX="${RELAY_IMAGE_PREFIX:-m4-}"
RELAY_LOCK_FILE="${RELAY_LOCK_FILE:-/var/lock/freebuddy-relay-deploy.lock}"
RELAY_HEALTH_TIMEOUT="${RELAY_HEALTH_TIMEOUT:-60}"
RELAY_KEEP_IMAGES="${RELAY_KEEP_IMAGES:-5}"
RELAY_MIN_FREE_KB="${RELAY_MIN_FREE_KB:-3145728}"
DEPLOY_DRY_RUN="${DEPLOY_DRY_RUN:-0}"

unset RELAY_IMAGE RELAY_SHA RELAY_DOMAIN RELAY_SOURCE RELAY_EXPECTED_MIGRATIONS

MANIFEST_TEXT=""
RELEASE_DIR=""
DB_PATH=""
DB_BACKUP=""
IM_DB_PATH=""
IM_DB_BACKUP=""
ENV_BACKUP=""
PREVIOUS_IMAGE=""
MIGRATIONS_BEFORE=""
MIGRATIONS_CHANGED=0
SWITCHED=0
VERIFIED=0
LOCK_HELD=0

log() { printf '[deploy] %s\n' "$*"; }
die_preflight() { log "ERROR: $*"; exit 2; }

# ---------------------------------------------------------------- helpers ----

env_file_value() { # KEY -> value or empty. Reads one key only; never prints the file. Absent key is not an error.
  { grep -E "^$1=" "$RELAY_ENV_FILE" 2>/dev/null || true; } | head -n 1 | cut -d= -f2- | tr -d '\r'
}

manifest_value() { # reads the in-memory manifest; never the env file
  printf '%s\n' "$MANIFEST_TEXT" | { grep -E "^$1=" || true; } | head -n 1 | cut -d= -f2- | tr -d '\r'
}

file_sha256() {
  python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"
}

verify_trusted_assets() { # root-only, read-only. Refuses drifted script or compose files.
  local listing line sum path actual count=0
  local seen_script=0 seen_compose=0 seen_m4=0
  listing=$(tar -xOf "$RELAY_BUNDLE" trusted.sha256 2>/dev/null || true)
  [ -n "$listing" ] || die_preflight "bundle is missing trusted.sha256"
  while IFS= read -r line || [ -n "$line" ]; do
    [ -z "$line" ] && continue
    sum=${line%% *}
    path=${line##* }
    case "$line" in
      "$sum  $path") ;;
      *) die_preflight "trusted.sha256 line is malformed" ;;
    esac
    case "$path" in
      freebuddy-relay-deploy.sh) seen_script=1 ;;
      deploy/compose.yaml) seen_compose=1 ;;
      deploy/compose.m4.yaml) seen_m4=1 ;;
      *) die_preflight "trusted.sha256 has an unexpected path" ;;
    esac
    [[ "$sum" =~ ^[0-9a-f]{64}$ ]] || die_preflight "trusted.sha256 hash is malformed"
    actual=$(file_sha256 "$RELAY_DEPLOY_ROOT/$path") || die_preflight "cannot hash trusted asset: $path"
    [ "$actual" = "$sum" ] || die_preflight "root-owned deploy assets differ from this commit. Install them as root: see DEPLOYMENT.md > 自动化发布 > 主机一次性准备"
    count=$((count + 1))
  done <<< "$listing"
  [ "$count" -eq 3 ] && [ "$seen_script" -eq 1 ] && [ "$seen_compose" -eq 1 ] && [ "$seen_m4" -eq 1 ] \
    || die_preflight "trusted.sha256 must list the script and both compose files"
  log "trusted assets match this commit"
}

file_owner_uid() { ls -ln "$1" | awk '{print $3}'; }

compose() {
  docker compose --project-directory "$RELAY_DEPLOY_ROOT/deploy" \
    --env-file "$RELAY_ENV_FILE" \
    -f "$RELAY_DEPLOY_ROOT/deploy/compose.yaml" \
    -f "$RELAY_DEPLOY_ROOT/deploy/compose.m4.yaml" "$@"
}

relay_container_id() {
  docker ps -q --filter "label=com.docker.compose.project=$RELAY_PROJECT" \
    --filter "label=com.docker.compose.service=relay"
}

container_field() { docker inspect --format "$2" "$1" 2>/dev/null || true; }

image_label() { docker image inspect --format "{{ index .Config.Labels \"$2\" }}" "$1" 2>/dev/null || true; }

migrations_snapshot() { # "<count>:<v1>,<v2>,..." or "none"
  python3 - "$DB_PATH" <<'PY'
import sqlite3, sys
conn = sqlite3.connect("file:%s?mode=ro" % sys.argv[1], uri=True)
has = conn.execute("select count(*) from sqlite_master where type='table' and name='schema_migrations'").fetchone()[0]
if not has:
    print("none")
else:
    rows = [r[0] for r in conn.execute("select version from schema_migrations order by version")]
    print("%d:%s" % (len(rows), ",".join(str(r) for r in rows)))
conn.close()
PY
}

migrations_forward_only() { # before after -> 0 iff before is a prefix of after
  python3 - "$1" "$2" <<'PY'
import sys
def parse(snap):
    if snap == "none":
        return []
    _, rest = snap.split(":", 1)
    return [int(x) for x in rest.split(",") if x]
before = parse(sys.argv[1])
after = parse(sys.argv[2])
sys.exit(0 if len(after) >= len(before) and after[:len(before)] == before else 1)
PY
}

wait_healthy() { # container id -> 0 once healthy; gives up on exit/crash loops
  local cid="$1" deadline=$((SECONDS + RELAY_HEALTH_TIMEOUT)) status state restarts
  while ((SECONDS < deadline)); do
    status=$(container_field "$cid" '{{.State.Health.Status}}')
    if [ "$status" = "healthy" ]; then return 0; fi
    state=$(container_field "$cid" '{{.State.Status}}')
    restarts=$(container_field "$cid" '{{.RestartCount}}')
    if [ "$state" = "exited" ] || [ "$state" = "dead" ] || [ "${restarts:-0}" -ge 2 ]; then
      log "relay container is $state (restarts=${restarts:-0}); not waiting further"
      return 1
    fi
    sleep 2
  done
  log "relay container did not become healthy within ${RELAY_HEALTH_TIMEOUT}s (last status: ${status:-unknown})"
  return 1
}

# -------------------------------------------------------------- preflight ----

preflight() {
  # A real deploy needs root (sudo). A dry run is read-only, so it may also run unprivileged.
  if [ "$(id -u)" -ne 0 ] && [ "$DEPLOY_DRY_RUN" != "1" ]; then die_preflight "must run as root (via sudo)"; fi
  local cmd
  for cmd in docker python3 curl tar awk find df mktemp install; do
    command -v "$cmd" >/dev/null 2>&1 || die_preflight "missing required command: $cmd"
  done
  python3 -c "import sqlite3" 2>/dev/null || die_preflight "python3 has no sqlite3 module"

  local compose_version
  compose_version=$(docker compose version --short 2>/dev/null | sed -E 's/^v//; s/[+~].*$//') \
    || die_preflight "docker compose plugin is not available"
  log "docker compose ${compose_version}"
  [[ "$compose_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die_preflight "cannot parse docker compose version '$compose_version'"
  if ! awk -v v="$compose_version" 'BEGIN { split(v, p, "."); exit !(p[1] > 2 || (p[1] == 2 && p[2] >= 31)) }'; then
    die_preflight "docker compose >= 2.31 is required for '!override' (found $compose_version)"
  fi

  [ -f "$RELAY_ENV_FILE" ] || die_preflight "env file not found: $RELAY_ENV_FILE"
  if [ "$(file_owner_uid "$RELAY_ENV_FILE")" != "$(id -u "$RELAY_ENV_FILE_OWNER")" ]; then
    die_preflight "$RELAY_ENV_FILE must be owned by $RELAY_ENV_FILE_OWNER"
  fi
  if ! find "$RELAY_ENV_FILE" -maxdepth 0 \( -perm 0600 -o -perm 0400 \) | grep -q .; then
    die_preflight "$RELAY_ENV_FILE must have mode 0600 or 0400"
  fi
  local asset
  for asset in compose.yaml compose.m4.yaml Caddyfile; do
    [ -f "$RELAY_DEPLOY_ROOT/deploy/$asset" ] || die_preflight "missing trusted asset: $RELAY_DEPLOY_ROOT/deploy/$asset"
  done
  [ -f "$RELAY_BUNDLE" ] || die_preflight "bundle not found: $RELAY_BUNDLE"

  if [ -z "$RELAY_DATA_DIR" ]; then
    RELAY_DATA_DIR=$(env_file_value RELAY_DATA_DIR)
    RELAY_DATA_DIR="${RELAY_DATA_DIR:-/var/lib/freebuddy/remote-relay-m4}"
  fi
  DB_PATH="$RELAY_DATA_DIR/relay.db"
  IM_DB_PATH="${DB_PATH}.im"
  [ -f "$DB_PATH" ] || die_preflight "relay database not found: $DB_PATH"

  local free_kb
  free_kb=$(df -Pk "$RELAY_DATA_DIR" | awk 'NR==2 {print $4}')
  [ "${free_kb:-0}" -ge "$RELAY_MIN_FREE_KB" ] \
    || die_preflight "less than $((RELAY_MIN_FREE_KB / 1024)) MB free under $RELAY_DATA_DIR"

  local cid project
  cid=$(relay_container_id)
  if [ -n "$cid" ]; then
    project=$(container_field "$cid" '{{index .Config.Labels "com.docker.compose.project"}}')
    [ "$project" = "$RELAY_PROJECT" ] || die_preflight "running relay belongs to project '$project', expected '$RELAY_PROJECT'"
    PREVIOUS_IMAGE=$(container_field "$cid" '{{.Config.Image}}')
    log "running relay image: $PREVIOUS_IMAGE (health: $(container_field "$cid" '{{.State.Health.Status}}'))"
  else
    log "no relay container is running"
  fi
}

read_bundle() { # validates the manifest in memory. A dry run stops before any write.
  local image_tag
  MANIFEST_TEXT=$(tar -xOf "$RELAY_BUNDLE" manifest 2>/dev/null || true)
  RELAY_SHA=$(manifest_value RELAY_SHA)
  [[ "$RELAY_SHA" =~ ^[0-9a-f]{40}$ ]] || die_preflight "bundle manifest must carry RELAY_SHA as a 40-hex commit sha"

  RELAY_IMAGE=$(manifest_value RELAY_IMAGE)
  RELAY_DOMAIN=$(manifest_value RELAY_DOMAIN)
  RELAY_SOURCE=$(manifest_value RELAY_SOURCE)
  RELAY_EXPECTED_MIGRATIONS=$(manifest_value RELAY_EXPECTED_MIGRATIONS)
  if [ -n "$RELAY_EXPECTED_MIGRATIONS" ]; then
    [[ "$RELAY_EXPECTED_MIGRATIONS" =~ ^(none|[0-9]+:[0-9]+(,[0-9]+)*)$ ]] \
      || die_preflight "manifest RELAY_EXPECTED_MIGRATIONS has invalid format"
  fi
  [ "$DEPLOY_DRY_RUN" = "1" ] || DEPLOY_DRY_RUN="$(manifest_value RELAY_DRY_RUN)"
  DEPLOY_DRY_RUN="${DEPLOY_DRY_RUN:-0}"

  [[ "$RELAY_IMAGE" =~ ^[a-z0-9./_-]+:[a-zA-Z0-9._-]+$ ]] || die_preflight "manifest RELAY_IMAGE is not a valid image reference"
  [ "${RELAY_IMAGE%:*}" = "$RELAY_IMAGE_REPO" ] || die_preflight "image repository must be $RELAY_IMAGE_REPO"
  image_tag="${RELAY_IMAGE##*:}"
  [[ "$image_tag" =~ ^${RELAY_IMAGE_PREFIX}([0-9a-f]{7,40})$ ]] || die_preflight "image tag must look like ${RELAY_IMAGE_PREFIX}<short sha>"
  case "$RELAY_SHA" in "${BASH_REMATCH[1]}"*) ;; *) die_preflight "image tag sha is not a prefix of RELAY_SHA" ;; esac
  if [ -n "$RELAY_DOMAIN" ]; then
    [[ "$RELAY_DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]] || die_preflight "manifest RELAY_DOMAIN has invalid characters"
  else
    RELAY_DOMAIN=$(env_file_value RELAY_DOMAIN)
  fi
  [ -n "$RELAY_DOMAIN" ] || die_preflight "no public domain: set RELAY_DOMAIN in the env file or the manifest"
  [ "$DEPLOY_DRY_RUN" = "0" ] || [ "$DEPLOY_DRY_RUN" = "1" ] || die_preflight "RELAY_DRY_RUN must be 0 or 1"

  if ! tar -tf "$RELAY_BUNDLE" | grep -qx 'image.tar.gz' \
    || ! tar -tf "$RELAY_BUNDLE" | grep -qx 'trusted.sha256'; then
    die_preflight "bundle must contain 'manifest', 'image.tar.gz' and 'trusted.sha256'"
  fi
  verify_trusted_assets
  if [ "$DEPLOY_DRY_RUN" = "1" ]; then
    return 0
  fi

  RELEASE_DIR="$RELAY_DEPLOY_ROOT/releases/$RELAY_SHA"
  rm -rf -- "$RELEASE_DIR"
  install -d -m 0700 "$RELEASE_DIR"
  tar -xf "$RELAY_BUNDLE" -C "$RELEASE_DIR" --no-same-owner image.tar.gz \
    || die_preflight "bundle must contain 'manifest', 'image.tar.gz' and 'trusted.sha256'"
}

load_image() {
  local present revision
  present=$(docker image inspect --format '{{.Id}}' "$RELAY_IMAGE" 2>/dev/null || true)
  if [ -n "$present" ]; then
    log "image already present: $RELAY_IMAGE"
  elif [ "$DEPLOY_DRY_RUN" = "1" ]; then
    log "dry-run: would run docker load on image.tar.gz and verify its revision label"
    return 0
  else
    docker load -i "$RELEASE_DIR/image.tar.gz" | sed 's/^/[deploy]   /'
  fi
  revision=$(image_label "$RELAY_IMAGE" org.opencontainers.image.revision)
  [ "$revision" = "$RELAY_SHA" ] \
    || die_preflight "image $RELAY_IMAGE labels revision '${revision:-<none>}', expected $RELAY_SHA"
}

# ----------------------------------------------------------------- steps ----

backup_sqlite_file() { # src dst label (online sqlite backup, WAL-consistent, integrity checked)
  local src="$1" dst="$2" label="$3"
  install -m 0600 /dev/null "$dst"
  python3 - "$src" "$dst" <<'PY'
import sqlite3, sys
src = sqlite3.connect("file:%s?mode=ro" % sys.argv[1], uri=True)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
dst.close(); src.close()
chk = sqlite3.connect("file:%s?mode=ro&immutable=1" % sys.argv[2], uri=True)
result = chk.execute("pragma integrity_check").fetchone()[0]
chk.close()
if result != "ok":
    raise SystemExit("integrity_check failed: %s" % result)
PY
  log "$label backup: $dst ($(wc -c < "$dst" | tr -d ' ') bytes, integrity ok)"
}

backup_database() { # -> DB_BACKUP (and IM_DB_BACKUP when relay.db.im exists)
  local stamp tag
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  tag="${RELAY_IMAGE##*:}"
  DB_BACKUP="$RELAY_BACKUP_DIR/relay-m4-before-${tag}-${stamp}.db"
  backup_sqlite_file "$DB_PATH" "$DB_BACKUP" "database"
  if [ -f "$IM_DB_PATH" ]; then
    IM_DB_BACKUP="$RELAY_BACKUP_DIR/relay-m4-im-before-${tag}-${stamp}.db"
    backup_sqlite_file "$IM_DB_PATH" "$IM_DB_BACKUP" "im database"
  fi
}

backup_env_file() { # -> ENV_BACKUP (contains secrets: 0600, root-only)
  local stamp tag
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  tag="${RELAY_IMAGE##*:}"
  ENV_BACKUP="$RELAY_BACKUP_DIR/remote-relay-m4.env.before-${tag}-${stamp}"
  install -m 0600 "$RELAY_ENV_FILE" "$ENV_BACKUP"
  log "env file backup: $ENV_BACKUP"
}

set_env_image() { # rewrites only the RELAY_IMAGE line; atomic rename keeps 0600/root
  local tmp
  tmp=$(mktemp "$(dirname "$RELAY_ENV_FILE")/.relay-deploy.XXXXXXXX")
  awk -v image="$1" '
    BEGIN { done = 0 }
    /^RELAY_IMAGE=/ { if (!done) { print "RELAY_IMAGE=" image; done = 1 }; next }
    { print }
    END { if (!done) print "RELAY_IMAGE=" image }
  ' "$RELAY_ENV_FILE" > "$tmp"
  chmod 0600 "$tmp"
  chown "$RELAY_ENV_FILE_OWNER" "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$RELAY_ENV_FILE"
  log "env file: RELAY_IMAGE -> $1"
}

verify_deployment() { # -> 0 when every check passes; sets MIGRATIONS_CHANGED on schema drift
  local cid running revision body after
  cid=$(relay_container_id)
  [ -n "$cid" ] || { log "relay container not found after up"; return 1; }
  wait_healthy "$cid" || return 1
  running=$(container_field "$cid" '{{.Config.Image}}')
  [ "$running" = "$RELAY_IMAGE" ] || { log "container runs $running, expected $RELAY_IMAGE"; return 1; }
  revision=$(container_field "$cid" '{{index .Config.Labels "org.opencontainers.image.revision"}}')
  [ "$revision" = "$RELAY_SHA" ] || { log "container revision label '${revision:-<none>}', expected $RELAY_SHA"; return 1; }
  body=$(docker exec "$cid" wget -q -T 3 -O - http://127.0.0.1:8080/readyz 2>/dev/null) || { log "local /readyz failed"; return 1; }
  [[ "$body" == *'"database":"ok"'* ]] || { log "local /readyz unexpected body"; return 1; }
  body=$(curl -fsS -m 10 "https://$RELAY_DOMAIN/readyz" 2>/dev/null) || { log "public https://$RELAY_DOMAIN/readyz failed"; return 1; }
  [[ "$body" == *'"database":"ok"'* ]] || { log "public /readyz unexpected body"; return 1; }
  log "public https://$RELAY_DOMAIN/readyz: database ok"
  after=$(migrations_snapshot) || { log "cannot read schema_migrations after deploy"; return 1; }
  if [ "$after" != "$MIGRATIONS_BEFORE" ]; then
    MIGRATIONS_CHANGED=1
    if [ -n "$RELAY_EXPECTED_MIGRATIONS" ] && [ "$after" = "$RELAY_EXPECTED_MIGRATIONS" ] \
      && migrations_forward_only "$MIGRATIONS_BEFORE" "$after"; then
      log "schema migrations applied as expected: $MIGRATIONS_BEFORE -> $after"
    else
      log "schema migrations changed unexpectedly: $MIGRATIONS_BEFORE -> $after (expected ${RELAY_EXPECTED_MIGRATIONS:-$MIGRATIONS_BEFORE})"
      return 1
    fi
  fi
  return 0
}

rollback() { # reason; never returns
  log "deployment failed: $1"
  if [ "$MIGRATIONS_CHANGED" -eq 0 ] && [ -n "$MIGRATIONS_BEFORE" ]; then
    local current_migrations
    if current_migrations=$(migrations_snapshot 2>/dev/null); then
      [ "$current_migrations" = "$MIGRATIONS_BEFORE" ] || MIGRATIONS_CHANGED=1
    else
      MIGRATIONS_CHANGED=1
    fi
  fi
  if [ "$MIGRATIONS_CHANGED" -eq 1 ]; then
    log "new migrations were applied; automatic rollback is NOT allowed (runbook: restore the backup instead)."
    log "backup taken before this deploy: $DB_BACKUP"
    if [ -n "$IM_DB_BACKUP" ]; then
      log "im database backup taken before this deploy: $IM_DB_BACKUP"
    fi
    exit 4
  fi
  if [ -z "$ENV_BACKUP" ] || [ ! -f "$ENV_BACKUP" ]; then
    log "no env backup available; manual rollback required"
    exit 3
  fi
  log "rolling back to ${PREVIOUS_IMAGE:-<none>}"
  install -m 0600 "$ENV_BACKUP" "$RELAY_ENV_FILE" || { log "could not restore env file; manual rollback required"; exit 3; }
  if [ -z "$PREVIOUS_IMAGE" ]; then
    compose rm -sf relay >/dev/null 2>&1 || true
    log "relay container removed (none was running before this deploy)"
    exit 3
  fi
  if [ "$(env_file_value RELAY_IMAGE)" != "$PREVIOUS_IMAGE" ]; then
    set_env_image "$PREVIOUS_IMAGE"
  fi
  if compose up -d --no-deps --no-build relay >/dev/null 2>&1; then
    local cid
    cid=$(relay_container_id)
    if [ -n "$cid" ] && wait_healthy "$cid"; then
      log "rollback healthy: relay is back on $PREVIOUS_IMAGE"
    else
      log "rollback did not become healthy; manual intervention required"
    fi
  else
    log "rollback 'up' failed; manual intervention required"
  fi
  exit 3
}

cleanup_old_images() { # keeps newest RELAY_KEEP_IMAGES tags of this repo plus current/previous
  local keep=" $RELAY_IMAGE $PREVIOUS_IMAGE " tag used
  while IFS= read -r tag; do keep="$keep $RELAY_IMAGE_REPO:$tag "; done < <(
    docker images "$RELAY_IMAGE_REPO" --format '{{.Tag}}' | grep -E "^${RELAY_IMAGE_PREFIX}" | sort -r | head -n "$RELAY_KEEP_IMAGES")
  docker images "$RELAY_IMAGE_REPO" --format '{{.Tag}}' | grep -E "^${RELAY_IMAGE_PREFIX}" | while IFS= read -r tag; do
    case "$keep" in *" $RELAY_IMAGE_REPO:$tag "*) continue ;; esac
    used=$(docker ps -a --filter "ancestor=$RELAY_IMAGE_REPO:$tag" -q | head -n 1)
    [ -n "$used" ] && continue
    docker rmi "$RELAY_IMAGE_REPO:$tag" >/dev/null 2>&1 && log "removed old image $RELAY_IMAGE_REPO:$tag" || true
  done
}

on_exit() {
  local code=$?
  trap - EXIT
  if [ "$SWITCHED" -eq 1 ] && [ "$VERIFIED" -eq 0 ] && [ "$code" -ne 0 ] && [ "$code" -ne 3 ] && [ "$code" -ne 4 ]; then
    rollback "interrupted (exit $code)"
  fi
  if [ "$LOCK_HELD" -eq 1 ]; then flock -u 9 2>/dev/null || true; fi
  exit "$code"
}

# ------------------------------------------------------------------ main ----

trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if command -v flock >/dev/null 2>&1; then
  exec 9>"$RELAY_LOCK_FILE"
  flock -n 9 || die_preflight "another deploy is running"
  LOCK_HELD=1
fi

preflight
read_bundle
load_image
MIGRATIONS_BEFORE=$(migrations_snapshot) || die_preflight "cannot read schema_migrations from $DB_PATH"
log "schema migrations before: $MIGRATIONS_BEFORE"

if [ "$PREVIOUS_IMAGE" = "$RELAY_IMAGE" ]; then
  log "relay already runs $RELAY_IMAGE; nothing to do"
  exit 0
fi

log "target image: $RELAY_IMAGE (revision $RELAY_SHA${RELAY_SOURCE:+, source $RELAY_SOURCE})"
log "public domain for verification: $RELAY_DOMAIN"
if [ -n "$RELAY_EXPECTED_MIGRATIONS" ]; then
  log "expected schema migrations: $RELAY_EXPECTED_MIGRATIONS"
fi
if [ "$DEPLOY_DRY_RUN" = "1" ]; then
  cat <<EOF
[dry-run] no changes were made. A real run would:
  1. back up $DB_PATH -> $RELAY_BACKUP_DIR/relay-m4-before-<tag>-<utc>.db (and $IM_DB_PATH if present; sqlite online backup + integrity_check)
  2. back up $RELAY_ENV_FILE (0600) and set RELAY_IMAGE=$RELAY_IMAGE
  3. docker compose ... up -d --no-deps --no-build relay   (only the relay service)
  4. wait for health, verify the revision label, local + public /readyz, schema migrations (${RELAY_EXPECTED_MIGRATIONS:-unchanged})
  5. on failure without new migrations: restore the env backup and bring $PREVIOUS_IMAGE back
  6. keep the newest $RELAY_KEEP_IMAGES ${RELAY_IMAGE_REPO}:${RELAY_IMAGE_PREFIX}* images
EOF
  exit 0
fi

install -d -m 0700 "$RELAY_BACKUP_DIR"
backup_database
backup_env_file
set_env_image "$RELAY_IMAGE"
SWITCHED=1
compose up -d --no-deps --no-build relay | sed 's/^/[deploy]   /'

if verify_deployment; then
  VERIFIED=1
else
  rollback "post-deploy verification failed"
fi

cleanup_old_images
log "SUCCESS: relay $RELAY_IMAGE (revision $RELAY_SHA) is healthy; database backup $DB_BACKUP"
