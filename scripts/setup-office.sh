#!/usr/bin/env bash
# Turnkey Office Document Engine selector & setup for IM.codes deployments.
# Supports switching between ONLYOFFICE Document Server, Collabora Online (CODE),
# or disabling remote Office editing cleanly while preserving named volumes.
#
# Usage:
#   ./scripts/setup-office.sh [--engine=onlyoffice|collabora|none] [target_dir]
set -euo pipefail

ENGINE=""
TARGET_ARG="."

for arg in "$@"; do
  case "$arg" in
    --engine=*)
      ENGINE="${arg#--engine=}"
      ;;
    --engine)
      echo "Error: use --engine=onlyoffice|collabora|none" >&2
      exit 1
      ;;
    -h|--help)
      echo "Usage: $0 [--engine=onlyoffice|collabora|none] [target_dir]"
      exit 0
      ;;
    *)
      TARGET_ARG="$arg"
      ;;
  esac
done

if [ ! -d "$TARGET_ARG" ]; then
  echo "Error: target directory not found: $TARGET_ARG" >&2
  exit 1
fi
TARGET_DIR="$(cd "$TARGET_ARG" && pwd)"
ENV_FILE="$TARGET_DIR/.env"
COMPOSE_FILE="$TARGET_DIR/docker-compose.yml"
COLLABORA_COMPOSE_FILE="$TARGET_DIR/docker-compose.collabora.yml"
CADDY_FILE="$TARGET_DIR/Caddyfile"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -z "$ENGINE" ]; then
  if [ -t 0 ]; then
    echo "Select Office Document Engine:"
    echo "  1) Collabora Online (CODE, MPL-2.0 — SaaS/commercial friendly)"
    echo "  2) ONLYOFFICE Document Server (self-hosted / existing enterprise default)"
    echo "  3) None (disable remote Office engine)"
    printf "Choice [1/2/3]: "
    read -r CHOICE
    case "$CHOICE" in
      1|collabora) ENGINE="collabora" ;;
      2|onlyoffice) ENGINE="onlyoffice" ;;
      3|none) ENGINE="none" ;;
      *)
        echo "Error: invalid selection '$CHOICE'." >&2
        exit 1
        ;;
    esac
  else
    echo "Error: --engine=onlyoffice|collabora|none is required in non-interactive mode." >&2
    exit 1
  fi
fi

ENGINE="$(printf '%s' "$ENGINE" | tr '[:upper:]' '[:lower:]')"
case "$ENGINE" in
  onlyoffice|collabora|none) ;;
  *)
    echo "Error: unsupported --engine='$ENGINE'. Expected onlyoffice, collabora, or none." >&2
    exit 1
    ;;
esac

if [ ! -f "$ENV_FILE" ]; then
  echo "Error: .env not found in $TARGET_DIR. Run ./gen-env.sh <domain> first." >&2
  exit 1
fi
if [ ! -f "$COMPOSE_FILE" ]; then
  echo "Error: docker-compose.yml not found in $TARGET_DIR." >&2
  exit 1
fi

read_env_key() {
  local key="$1"
  local file="$2"
  awk -F'=' -v k="$key" '
    /^[[:space:]]*#/ { next }
    {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      eq = index(line, "=")
      if (eq > 0) {
        lhs = substr(line, 1, eq - 1)
        gsub(/[[:space:]]/, "", lhs)
        if (lhs == k) {
          val = substr(line, eq + 1)
          sub(/^[[:space:]]+/, "", val)
          sub(/[[:space:]]+$/, "", val)
          sub(/^["'"'"']/, "", val)
          sub(/["'"'"']$/, "", val)
          print val
        }
      }
    }
  ' "$file" | tail -n 1
}

upsert_env_keys() {
  local file="$1"
  shift
  local tmp
  tmp="$(mktemp)"
  cp "$file" "$tmp"
  while [ $# -ge 2 ]; do
    local k="$1"
    local v="$2"
    shift 2
    local next_tmp
    next_tmp="$(mktemp)"
    awk -v k="$k" -v v="$v" '
      BEGIN { found = 0 }
      {
        line = $0
        if (line ~ "^[[:space:]]*" k "=") {
          print k "=" v
          found = 1
          next
        }
        print $0
      }
      END {
        if (!found) print k "=" v
      }
    ' "$tmp" > "$next_tmp"
    mv "$next_tmp" "$tmp"
  done
  cat "$tmp" > "$file"
  rm -f "$tmp"
  chmod 600 "$file"
}

remove_env_key() {
  local file="$1"
  local k="$2"
  local tmp
  tmp="$(mktemp)"
  awk -v k="$k" '
    $0 ~ "^[[:space:]]*" k "=" { next }
    { print $0 }
  ' "$file" > "$tmp"
  cat "$tmp" > "$file"
  rm -f "$tmp"
  chmod 600 "$file"
}

resolve_compose_public_port() {
  local compose_file="$1"
  local env_file="$2"
  local raw
  raw="$(awk '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      match($0, /^[[:space:]]*/)
      indent = RLENGTH
      line = substr($0, indent + 1)
    }
    indent == 0 && line ~ /^services:[[:space:]]*$/ { in_services=1; next }
    indent == 0 && line !~ /^services:/ { in_services=0; in_server=0; in_env=0 }
    in_services && !in_server && line ~ /^server:[[:space:]]*$/ {
      in_server=1; server_indent=indent; next
    }
    in_server && indent <= server_indent { in_server=0; in_env=0 }
    in_server && !in_env && line ~ /^environment:[[:space:]]*$/ {
      in_env=1; env_indent=indent; next
    }
    in_env && indent <= env_indent { in_env=0 }
    in_env && (line ~ /^PORT:[[:space:]]*/ || line ~ /^-[[:space:]]*PORT=/) {
      val = line
      if (val ~ /^PORT:/) {
        sub(/^PORT:[[:space:]]*/, "", val)
      } else {
        sub(/^-[[:space:]]*PORT=/, "", val)
      }
      sub(/[[:space:]]+#.*$/, "", val)
      sub(/[[:space:]]+$/, "", val)
      gsub(/^["'"'"']|["'"'"']$/, "", val)
      print val
      exit
    }
  ' "$compose_file")"

  if [[ "$raw" =~ ^[0-9]+$ ]]; then
    printf '%s' "$raw"
    return
  fi

  local env_port
  env_port="$(read_env_key "PORT" "$env_file")"
  if [ -n "$env_port" ]; then
    printf '%s' "$env_port"
    return
  fi

  if [[ "$raw" =~ ^\$\{PORT:-([0-9]+)\}$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
    return
  fi

  printf '19138'
}

if ! docker info >/dev/null 2>&1; then
  echo "Error: Docker is not running or not accessible." >&2
  exit 1
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker compose)
elif docker-compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker-compose)
else
  echo "Error: neither 'docker compose' nor 'docker-compose' is available." >&2
  exit 1
fi

stop_and_remove_service() {
  local service="$1"
  shift
  # Inspect container state first: stay idempotent only when the service/container is genuinely absent.
  local ps_out ps_rc
  ps_out="$("${COMPOSE_CMD[@]}" "$@" --env-file "$ENV_FILE" ps -aq "$service" 2>&1)"
  ps_rc=$?
  if [ "$ps_rc" -ne 0 ]; then
    if printf '%s' "$ps_out" | grep -qi "no such service"; then
      return 0
    fi
    echo "Error: failed to inspect deactivated service '$service': $ps_out" >&2
    exit 1
  fi
  if [ -z "$ps_out" ]; then
    return 0
  fi
  if ! "${COMPOSE_CMD[@]}" "$@" --env-file "$ENV_FILE" stop "$service"; then
    echo "Error: failed to stop deactivated service '$service'; aborting engine switch." >&2
    exit 1
  fi
  if ! "${COMPOSE_CMD[@]}" "$@" --env-file "$ENV_FILE" rm -f "$service"; then
    echo "Error: failed to remove deactivated service '$service'; aborting engine switch." >&2
    exit 1
  fi
}

# Prevent caller shell OFFICE_ENGINE / COLLABORA_* / ONLYOFFICE_* overrides from
# silently overriding the explicit --engine choice or .env settings during compose calls.
unset OFFICE_ENGINE ONLYOFFICE_ENABLED COLLABORA_ENABLED \
  COLLABORA_PUBLIC_URL COLLABORA_INTERNAL_URL \
  COLLABORA_WOPI_HOST_URL COLLABORA_WOPI_INTERNAL_HOST COLLABORA_WOPI_INTERNAL_PORT

if [ "$ENGINE" = "onlyoffice" ]; then
  if [ -f "$COLLABORA_COMPOSE_FILE" ]; then
    stop_and_remove_service collabora -f "$COMPOSE_FILE" -f "$COLLABORA_COMPOSE_FILE"
  fi
  upsert_env_keys "$ENV_FILE" \
    OFFICE_ENGINE onlyoffice \
    COLLABORA_ENABLED false
  export OFFICE_ENGINE=onlyoffice
  exec "$SCRIPT_DIR/setup-onlyoffice.sh" "$TARGET_DIR"
fi

if [ "$ENGINE" = "none" ]; then
  stop_and_remove_service onlyoffice -f "$COMPOSE_FILE"
  if [ -f "$COLLABORA_COMPOSE_FILE" ]; then
    stop_and_remove_service collabora -f "$COMPOSE_FILE" -f "$COLLABORA_COMPOSE_FILE"
  fi
  upsert_env_keys "$ENV_FILE" \
    OFFICE_ENGINE none \
    ONLYOFFICE_ENABLED false \
    COLLABORA_ENABLED false
  export OFFICE_ENGINE=none
  "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d server caddy
  echo "Office engine disabled (OFFICE_ENGINE=none)."
  exit 0
fi

RAW_DOMAIN="$(read_env_key "DOMAIN" "$ENV_FILE")"
CLEAN_DOMAIN="$(printf '%s' "$RAW_DOMAIN" | sed -E 's#^https?://##I; s#/+$##')"
if [ -z "$CLEAN_DOMAIN" ]; then
  echo "Error: DOMAIN is missing or empty in $ENV_FILE." >&2
  exit 1
fi

COLLABORA_PUBLIC_URL="$(read_env_key "COLLABORA_PUBLIC_URL" "$ENV_FILE")"
COLLABORA_INTERNAL_URL="$(read_env_key "COLLABORA_INTERNAL_URL" "$ENV_FILE")"
PUBLIC_PORT="$(resolve_compose_public_port "$COMPOSE_FILE" "$ENV_FILE")"
COLLABORA_WOPI_INTERNAL_HOST="$(read_env_key "COLLABORA_WOPI_INTERNAL_HOST" "$ENV_FILE")"

RAW_WOPI_PORT="$(read_env_key "COLLABORA_WOPI_INTERNAL_PORT" "$ENV_FILE")"
COLLABORA_WOPI_INTERNAL_PORT="${RAW_WOPI_PORT:-19139}"
if ! [[ "$COLLABORA_WOPI_INTERNAL_PORT" =~ ^[0-9]+$ ]] || [ "$COLLABORA_WOPI_INTERNAL_PORT" -lt 1 ] || [ "$COLLABORA_WOPI_INTERNAL_PORT" -gt 65535 ]; then
  echo "Error: invalid COLLABORA_WOPI_INTERNAL_PORT '$COLLABORA_WOPI_INTERNAL_PORT' in $ENV_FILE (must be 1..65535)." >&2
  exit 1
fi
if [ "$COLLABORA_WOPI_INTERNAL_PORT" = "$PUBLIC_PORT" ]; then
  echo "Error: COLLABORA_WOPI_INTERNAL_PORT ($COLLABORA_WOPI_INTERNAL_PORT) conflicts with public PORT ($PUBLIC_PORT)." >&2
  exit 1
fi

# Never persist derivable local Compose URLs into .env so changing COLLABORA_WOPI_INTERNAL_PORT
# or DOMAIN stays single-sourced. Migrate any prior auto-generated `http://server:<digits>` URL
# regardless of old port (unless COLLABORA_WOPI_HOST_URL_EXPLICIT=true), while preserving custom
# upstream hosts, schemes, or paths verbatim.
COLLABORA_WOPI_HOST_URL="$(read_env_key "COLLABORA_WOPI_HOST_URL" "$ENV_FILE")"
COLLABORA_WOPI_HOST_URL_EXPLICIT="$(read_env_key "COLLABORA_WOPI_HOST_URL_EXPLICIT" "$ENV_FILE")"
if [ -z "$COLLABORA_WOPI_HOST_URL" ]; then
  remove_env_key "$ENV_FILE" COLLABORA_WOPI_HOST_URL
elif [ "$COLLABORA_WOPI_HOST_URL_EXPLICIT" != "true" ] && [[ "$COLLABORA_WOPI_HOST_URL" =~ ^http://server:[0-9]+/?$ ]]; then
  remove_env_key "$ENV_FILE" COLLABORA_WOPI_HOST_URL
  COLLABORA_WOPI_HOST_URL=""
fi

if [ "$COLLABORA_PUBLIC_URL" = "https://${CLEAN_DOMAIN}/collabora" ]; then
  remove_env_key "$ENV_FILE" COLLABORA_PUBLIC_URL
  COLLABORA_PUBLIC_URL=""
fi
if [ "$COLLABORA_INTERNAL_URL" = "http://collabora:9980" ]; then
  remove_env_key "$ENV_FILE" COLLABORA_INTERNAL_URL
  COLLABORA_INTERNAL_URL=""
fi
if [ "$COLLABORA_WOPI_INTERNAL_HOST" = "0.0.0.0" ]; then
  remove_env_key "$ENV_FILE" COLLABORA_WOPI_INTERNAL_HOST
  COLLABORA_WOPI_INTERNAL_HOST=""
fi

if [ ! -f "$COLLABORA_COMPOSE_FILE" ]; then
  if [ -f "$REPO_ROOT/docker-compose.collabora.yml" ]; then
    cp "$REPO_ROOT/docker-compose.collabora.yml" "$COLLABORA_COMPOSE_FILE"
  else
    echo "Error: docker-compose.collabora.yml not found." >&2
    exit 1
  fi
fi

if [ ! -f "$CADDY_FILE" ]; then
  cat > "$CADDY_FILE" <<EOF
${CLEAN_DOMAIN} {
	handle /collabora/* {
		reverse_proxy collabora:9980 {
			header_up X-Forwarded-Proto {scheme}
			header_up X-Forwarded-Host {host}
		}
	}
	reverse_proxy server:19138
}
EOF
elif ! grep -q "handle[[:space:]]\+/collabora/\*" "$CADDY_FILE"; then
  TMP_CADDY="$(mktemp)"
  if awk '
    BEGIN { inserted = 0 }
    {
      trimmed = $0
      sub(/^[[:space:]]+/, "", trimmed)
      if (trimmed ~ /^reverse_proxy([[:space:]]|$)/ && trimmed ~ /19138/ && !inserted) {
        print "\thandle /collabora/* {"
        print "\t\treverse_proxy collabora:9980 {"
        print "\t\t\theader_up X-Forwarded-Proto {scheme}"
        print "\t\t\theader_up X-Forwarded-Host {host}"
        print "\t\t}"
        print "\t}"
        inserted = 1
      }
      print $0
    }
    END { if (!inserted) exit 2 }
  ' "$CADDY_FILE" > "$TMP_CADDY"; then
    cat "$TMP_CADDY" > "$CADDY_FILE"
    rm -f "$TMP_CADDY"
  else
    rm -f "$TMP_CADDY"
    echo "Error: could not locate server upstream reverse_proxy (:19138) in $CADDY_FILE." >&2
    exit 1
  fi
fi

stop_and_remove_service onlyoffice -f "$COMPOSE_FILE"

upsert_env_keys "$ENV_FILE" \
  OFFICE_ENGINE collabora \
  ONLYOFFICE_ENABLED false \
  COLLABORA_ENABLED true

if [ -n "$COLLABORA_PUBLIC_URL" ]; then
  upsert_env_keys "$ENV_FILE" COLLABORA_PUBLIC_URL "$COLLABORA_PUBLIC_URL"
fi
if [ -n "$COLLABORA_INTERNAL_URL" ]; then
  upsert_env_keys "$ENV_FILE" COLLABORA_INTERNAL_URL "$COLLABORA_INTERNAL_URL"
fi
if [ -n "$COLLABORA_WOPI_HOST_URL" ]; then
  upsert_env_keys "$ENV_FILE" COLLABORA_WOPI_HOST_URL "$COLLABORA_WOPI_HOST_URL"
fi
if [ -n "$COLLABORA_WOPI_INTERNAL_HOST" ]; then
  upsert_env_keys "$ENV_FILE" COLLABORA_WOPI_INTERNAL_HOST "$COLLABORA_WOPI_INTERNAL_HOST"
fi
if [ -n "$RAW_WOPI_PORT" ]; then
  upsert_env_keys "$ENV_FILE" COLLABORA_WOPI_INTERNAL_PORT "$RAW_WOPI_PORT"
fi

export OFFICE_ENGINE=collabora

echo "Starting Collabora Online (CODE) and updating server + Caddy..."
"${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" -f "$COLLABORA_COMPOSE_FILE" --env-file "$ENV_FILE" up -d collabora server caddy

echo "Reloading Caddy configuration..."
if "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" -f "$COLLABORA_COMPOSE_FILE" --env-file "$ENV_FILE" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  echo "Caddy configuration reloaded successfully."
else
  "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" -f "$COLLABORA_COMPOSE_FILE" --env-file "$ENV_FILE" restart caddy
fi

echo ""
echo "Collabora Online (WOPI) is enabled at: ${COLLABORA_PUBLIC_URL:-https://${CLEAN_DOMAIN}/collabora}"
