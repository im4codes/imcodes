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
  local orig_perm
  orig_perm="$(stat -c '%a' "$file" 2>/dev/null || stat -f '%Lp' "$file" 2>/dev/null || true)"
  local tmp
  tmp="$(mktemp)"
  awk -v k="$k" '
    $0 ~ "^[[:space:]]*" k "=" { next }
    { print $0 }
  ' "$file" > "$tmp"
  cat "$tmp" > "$file"
  rm -f "$tmp"
  if [ -n "$orig_perm" ]; then
    chmod "$orig_perm" "$file" 2>/dev/null || chmod 600 "$file"
  else
    chmod 600 "$file"
  fi
}

upgrade_collabora_compose() {
  local compose_file="$1"
  local base_compose="${2:-}"
  local env_file="${3:-}"
  local target_dir
  target_dir="$(dirname "$compose_file")"
  local orig_perm
  orig_perm="$(stat -c '%a' "$compose_file" 2>/dev/null || stat -f '%Lp' "$compose_file" 2>/dev/null || true)"
  local tmp
  if ! tmp="$(mktemp "${target_dir}/.docker-compose.collabora.yml.candidate.XXXXXX")"; then
    echo "Error: failed to create candidate file; preserving $compose_file." >&2
    exit 1
  fi
  if [ -n "$orig_perm" ]; then
    if ! chmod "$orig_perm" "$tmp" 2>/dev/null; then
      rm -f "$tmp"
      echo "Error: failed to set original permissions $orig_perm on candidate file; preserving $compose_file." >&2
      exit 1
    fi
  fi
  if awk '
    function parse_extra_line(rem, info,    sq, dq, first_char, val, trailing, len, escaped, end_idx, k, ch, c_idx) {
      sq = sprintf("%c", 39);
      dq = sprintf("%c", 34);
      info["is_block"] = 0;
      info["quote"] = "none";
      info["val"] = "";
      info["trailing"] = "";
      info["has_welcome"] = 0;

      if (rem ~ /^[>|]/) {
        info["is_block"] = 1;
        info["quote"] = "block";
        return;
      }

      first_char = substr(rem, 1, 1);
      if (first_char == dq) {
        info["quote"] = "double";
        len = length(rem);
        escaped = 0;
        end_idx = 0;
        for (k = 2; k <= len; k++) {
          ch = substr(rem, k, 1);
          if (escaped) {
            escaped = 0;
          } else if (ch == "\\") {
            escaped = 1;
          } else if (ch == dq) {
            end_idx = k;
            break;
          }
        }
        if (end_idx > 0) {
          val = substr(rem, 2, end_idx - 2);
          trailing = substr(rem, end_idx + 1);
        } else {
          val = substr(rem, 2);
          trailing = "";
        }
      } else if (first_char == sq) {
        info["quote"] = "single";
        len = length(rem);
        end_idx = 0;
        for (k = 2; k <= len; k++) {
          ch = substr(rem, k, 1);
          if (ch == sq) {
            if (k < len && substr(rem, k + 1, 1) == sq) {
              k++;
            } else {
              end_idx = k;
              break;
            }
          }
        }
        if (end_idx > 0) {
          val = substr(rem, 2, end_idx - 2);
          trailing = substr(rem, end_idx + 1);
        } else {
          val = substr(rem, 2);
          trailing = "";
        }
      } else {
        info["quote"] = "none";
        val = rem;
        trailing = "";
        if (val ~ /^#/) {
          val = "";
          trailing = " " rem;
        } else {
          c_idx = match(val, /[[:space:]]+#/);
          if (c_idx > 0) {
            trailing = substr(val, c_idx);
            val = substr(val, 1, c_idx - 1);
          }
        }
      }

      if (trailing != "" && trailing !~ /^[[:space:]]/) {
        trailing = " " trailing;
      }

      gsub(/[[:space:]]*\$\{COLLABORA_EXTRA_PARAMS:-?[^}]*\}/, "", val);
      sub(/[[:space:]]+$/, "", val);
      sub(/^[[:space:]]+/, "", val);
      info["val"] = val;
      info["trailing"] = trailing;
      if (val ~ /(^|[[:space:]])--o:welcome\.enable=false($|[[:space:]])/) {
        info["has_welcome"] = 1;
      } else {
        info["has_welcome"] = 0;
      }
    }

    BEGIN {
      sq = sprintf("%c", 39);
      dq = sprintf("%c", 34);
      in_services = 0;
      in_collab = 0;
      collab_indent = -1;
      in_env = 0;
      env_indent = -1;
      in_vol = 0;
      vol_indent = -1;
      has_welcome = 0;
      has_css_mount = 0;
      has_js_mount = 0;
      vol_section_seen = 0;
      in_extra_block_pass1 = 0;
      extra_block_indent_pass1 = -1;
    }

    {
      lines[NR] = $0;
      raw = $0;
      trimmed = raw;
      sub(/^[[:space:]]+/, "", trimmed);

      if (trimmed == "" || trimmed ~ /^#/) {
        next;
      }

      match(raw, /^[[:space:]]*/);
      indent = RLENGTH;

      if (indent == 0 && trimmed ~ /^services:[[:space:]]*$/) {
        in_services = 1;
        in_collab = 0;
        next;
      }
      if (indent == 0 && trimmed !~ /^services:/) {
        in_services = 0;
        in_collab = 0;
      }

      if (in_services && !in_collab && trimmed ~ /^collabora:[[:space:]]*$/) {
        in_collab = 1;
        collab_indent = indent;
        next;
      }

      if (in_collab) {
        if (indent <= collab_indent) {
          in_collab = 0;
          in_env = 0;
          in_vol = 0;
        } else {
          if (trimmed ~ /^environment:[[:space:]]*$/) {
            in_env = 1;
            env_indent = indent;
            in_vol = 0;
            next;
          }
          if (trimmed ~ /^volumes:[[:space:]]*$/) {
            in_vol = 1;
            vol_indent = indent;
            in_env = 0;
            next;
          }

          if (in_env) {
            if (indent <= env_indent) {
              in_env = 0;
              in_extra_block_pass1 = 0;
            } else if (trimmed ~ /^extra_params:[[:space:]]*/) {
              rem = trimmed;
              sub(/^extra_params:[[:space:]]*/, "", rem);
              delete extra_info_p1;
              parse_extra_line(rem, extra_info_p1);
              if (extra_info_p1["is_block"]) {
                in_extra_block_pass1 = 1;
                extra_block_indent_pass1 = indent;
              } else if (extra_info_p1["has_welcome"]) {
                has_welcome = 1;
              }
            } else if (in_extra_block_pass1) {
              if (indent > extra_block_indent_pass1) {
                clean_line = trimmed;
                gsub(/[[:space:]]*\$\{COLLABORA_EXTRA_PARAMS:-?[^}]*\}/, "", clean_line);
                if (clean_line ~ /(^|[[:space:]])--o:welcome\.enable=false($|[[:space:]])/) {
                  has_welcome = 1;
                }
              } else {
                in_extra_block_pass1 = 0;
              }
            }
          }

          if (in_vol) {
            if (indent <= vol_indent) {
              in_vol = 0;
            } else if (trimmed ~ /^-/) {
              if (trimmed ~ /branding-custom\.css/ && trimmed ~ /\/usr\/share\/coolwsd\/browser\/dist\/branding\.css:ro/) {
                has_css_mount = 1;
              }
              if (trimmed ~ /branding-custom\.js/ && trimmed ~ /\/usr\/share\/coolwsd\/browser\/dist\/branding\.js:ro/) {
                has_js_mount = 1;
              }
            }
          }
        }
      }
    }
    END {
      if (collab_indent == -1) {
        exit 2;
      }

      in_services = 0;
      in_collab = 0;
      in_env = 0;
      in_vol = 0;
      vol_section_seen = 0;
      in_extra_block = 0;
      extra_block_indent = -1;
      extra_cont_indent = -1;
      sq = sprintf("%c", 39);
      dq = sprintf("%c", 34);

      for (i = 1; i <= NR; i++) {
        l = lines[i];
        raw = l;
        trimmed = raw;
        sub(/^[[:space:]]+/, "", trimmed);

        if (trimmed == "" || trimmed ~ /^#/) {
          print l;
          continue;
        }

        match(raw, /^[[:space:]]*/);
        cur_indent = RLENGTH;

        if (in_extra_block) {
          if (cur_indent > extra_block_indent) {
            if (extra_cont_indent == -1) {
              extra_cont_indent = cur_indent;
            }
            clean_line = trimmed;
            gsub(/[[:space:]]*\$\{COLLABORA_EXTRA_PARAMS:-?[^}]*\}/, "", clean_line);
            if (clean_line ~ /(^|[[:space:]])--o:welcome\.enable=false($|[[:space:]])/) {
              has_welcome = 1;
            }
            gsub(/[[:space:]]*\$\{COLLABORA_EXTRA_PARAMS:-?[^}]*\}/, "", l);
            print l;
            continue;
          } else {
            if (!has_welcome) {
              if (extra_cont_indent == -1) {
                extra_cont_indent = extra_block_indent + 2;
              }
              indent_str = sprintf("%*s", extra_cont_indent, "");
              print indent_str "--o:welcome.enable=false";
              has_welcome = 1;
            }
            in_extra_block = 0;
          }
        }

        if (cur_indent == 0 && trimmed ~ /^services:[[:space:]]*$/) {
          in_services = 1;
          in_collab = 0;
          print l;
          continue;
        }
        if (cur_indent == 0 && trimmed !~ /^services:/) {
          if (in_vol && (!has_css_mount || !has_js_mount)) {
            indent_str = sprintf("%*s", vol_indent + 2, "");
            if (!has_css_mount) {
              print indent_str "- ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
              has_css_mount = 1;
            }
            if (!has_js_mount) {
              print indent_str "- ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
              has_js_mount = 1;
            }
          }
          if (in_collab && !vol_section_seen) {
            indent_str = sprintf("%*s", collab_indent + 2, "");
            print indent_str "volumes:";
            print indent_str "  - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
            print indent_str "  - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
            has_css_mount = 1;
            has_js_mount = 1;
          }
          in_services = 0;
          in_collab = 0;
        }

        if (in_services && !in_collab && trimmed ~ /^collabora:[[:space:]]*$/) {
          in_collab = 1;
          print l;
          continue;
        }

        if (trimmed ~ /^COLLABORA_HIDE_BRANDING:[[:space:]]*/) {
          continue;
        }

        if (in_collab) {
          if (cur_indent <= collab_indent) {
            if (in_vol && (!has_css_mount || !has_js_mount)) {
              indent_str = sprintf("%*s", vol_indent + 2, "");
              if (!has_css_mount) {
                print indent_str "- ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
                has_css_mount = 1;
              }
              if (!has_js_mount) {
                print indent_str "- ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
                has_js_mount = 1;
              }
            }
            if (!vol_section_seen) {
              indent_str = sprintf("%*s", collab_indent + 2, "");
              print indent_str "volumes:";
              print indent_str "  - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
              print indent_str "  - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
              has_css_mount = 1;
              has_js_mount = 1;
            }
            in_collab = 0;
            in_env = 0;
            in_vol = 0;
          } else {
            if (in_vol && cur_indent <= vol_indent) {
              indent_str = sprintf("%*s", vol_indent + 2, "");
              if (!has_css_mount) {
                print indent_str "- ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
                has_css_mount = 1;
              }
              if (!has_js_mount) {
                print indent_str "- ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
                has_js_mount = 1;
              }
              in_vol = 0;
            }

            if (trimmed ~ /^environment:[[:space:]]*$/) {
              in_env = 1;
              in_vol = 0;
              print l;
              continue;
            }
            if (trimmed ~ /^volumes:[[:space:]]*$/) {
              in_vol = 1;
              vol_indent = cur_indent;
              in_env = 0;
              vol_section_seen = 1;
              print l;
              continue;
            }

            if (in_env) {
              if (cur_indent <= env_indent) {
                in_env = 0;
              } else if (trimmed ~ /^extra_params:[[:space:]]*/) {
                lead_spaces = sprintf("%*s", cur_indent, "");
                rem = trimmed;
                sub(/^extra_params:[[:space:]]*/, "", rem);
                delete extra_info_p2;
                parse_extra_line(rem, extra_info_p2);

                if (extra_info_p2["is_block"]) {
                  in_extra_block = 1;
                  extra_block_indent = cur_indent;
                  extra_cont_indent = -1;
                  print l;
                  continue;
                } else if (!has_welcome) {
                  val = extra_info_p2["val"];
                  trailing = extra_info_p2["trailing"];
                  new_val = (val == "" ? "--o:welcome.enable=false" : val " --o:welcome.enable=false");

                  if (extra_info_p2["quote"] == "double") {
                    l = lead_spaces "extra_params: \"" new_val "\"" trailing;
                  } else if (extra_info_p2["quote"] == "single") {
                    l = lead_spaces "extra_params: " sq new_val sq trailing;
                  } else {
                    l = lead_spaces "extra_params: " new_val trailing;
                  }
                  has_welcome = 1;
                } else {
                  val = extra_info_p2["val"];
                  trailing = extra_info_p2["trailing"];
                  if (extra_info_p2["quote"] == "double") {
                    l = lead_spaces "extra_params: \"" val "\"" trailing;
                  } else if (extra_info_p2["quote"] == "single") {
                    l = lead_spaces "extra_params: " sq val sq trailing;
                  } else {
                    l = lead_spaces "extra_params: " val trailing;
                  }
                }
                print l;
                continue;
              }
            }

            if (in_vol) {
              if (trimmed ~ /^-/) {
                if (trimmed ~ /branding-custom\.css/) {
                  indent_str = sprintf("%*s", cur_indent, "");
                  print indent_str "- ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
                  has_css_mount = 1;
                  if (!has_js_mount) {
                    print indent_str "- ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
                    has_js_mount = 1;
                  }
                  continue;
                }
                if (trimmed ~ /branding-custom\.js/) {
                  indent_str = sprintf("%*s", cur_indent, "");
                  print indent_str "- ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
                  has_js_mount = 1;
                  continue;
                }
              }
            }
          }
        }

        print l;
      }

      if (in_extra_block) {
        if (!has_welcome) {
          if (extra_cont_indent == -1) {
            extra_cont_indent = extra_block_indent + 2;
          }
          indent_str = sprintf("%*s", extra_cont_indent, "");
          print indent_str "--o:welcome.enable=false";
          has_welcome = 1;
        }
        in_extra_block = 0;
      }

      if (in_vol && (!has_css_mount || !has_js_mount)) {
        indent_str = sprintf("%*s", vol_indent + 2, "");
        if (!has_css_mount) {
          print indent_str "- ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
          has_css_mount = 1;
        }
        if (!has_js_mount) {
          print indent_str "- ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
          has_js_mount = 1;
        }
      }

      if (in_collab && !vol_section_seen) {
        indent_str = sprintf("%*s", collab_indent + 2, "");
        print indent_str "volumes:";
        print indent_str "  - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro";
        print indent_str "  - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro";
        has_css_mount = 1;
        has_js_mount = 1;
      }
    }
  ' "$compose_file" > "$tmp"; then
    # Candidate validation using compose config if available
    if [ -n "$base_compose" ] && [ -f "$base_compose" ] && command -v docker >/dev/null 2>&1; then
      local env_args=()
      if [ -n "$env_file" ] && [ -f "$env_file" ]; then
        env_args=(--env-file "$env_file")
      fi
      local compose_exec=(docker compose)
      if [ -n "${COMPOSE_CMD[*]:-}" ]; then
        compose_exec=("${COMPOSE_CMD[@]}")
      fi

      local rendered render_err_file
      render_err_file="$(mktemp 2>/dev/null || printf '%s' /dev/null)"
      if ! rendered="$("${compose_exec[@]}" "${env_args[@]}" -f "$base_compose" -f "$tmp" config 2>"$render_err_file")"; then
        local render_err=""
        if [ "$render_err_file" != "/dev/null" ]; then
          render_err="$(cat "$render_err_file" 2>/dev/null || true)"
          rm -f "$render_err_file"
        fi
        rm -f "$tmp"
        echo "Error: candidate configuration failed compose config validation; preserving $compose_file." >&2
        if [ -n "$render_err" ]; then
          printf '%s\n' "$render_err" >&2
        fi
        exit 1
      fi
      [ "$render_err_file" = "/dev/null" ] || rm -f "$render_err_file"
      if [ -z "$rendered" ] || ! printf '%s\n' "$rendered" | grep -F 'collabora:' >/dev/null; then
        rm -f "$tmp"
        echo "Error: candidate configuration does not contain collabora service; preserving $compose_file." >&2
        exit 1
      fi
      if ! printf '%s\n' "$rendered" | grep -E '(^|[[:space:]'\''"])--o:welcome\.enable=false($|[[:space:]'\''"])' >/dev/null; then
        rm -f "$tmp"
        echo "Error: candidate configuration missing --o:welcome.enable=false in Collabora parameters; preserving $compose_file." >&2
        exit 1
      fi
      if ! printf '%s\n' "$rendered" | grep -F '/usr/share/coolwsd/browser/dist/branding.css' >/dev/null; then
        rm -f "$tmp"
        echo "Error: candidate configuration missing branding.css volume mount in Collabora; preserving $compose_file." >&2
        exit 1
      fi
      if ! printf '%s\n' "$rendered" | grep -F '/usr/share/coolwsd/browser/dist/branding.js' >/dev/null; then
        rm -f "$tmp"
        echo "Error: candidate configuration missing branding.js volume mount in Collabora; preserving $compose_file." >&2
        exit 1
      fi
    fi

    if ! grep -q -- '--o:welcome\.enable=false' "$tmp" || \
       ! grep -q 'branding-custom\.css:/usr/share/coolwsd/browser/dist/branding\.css:ro' "$tmp" || \
       ! grep -q 'branding-custom\.js:/usr/share/coolwsd/browser/dist/branding\.js:ro' "$tmp"; then
      rm -f "$tmp"
      echo "Error: candidate configuration verification failed; preserving $compose_file." >&2
      exit 1
    fi

    local cand_perm
    cand_perm="$(stat -c '%a' "$tmp" 2>/dev/null || stat -f '%Lp' "$tmp" 2>/dev/null || true)"
    if [ -n "$orig_perm" ] && [ "$cand_perm" != "$orig_perm" ]; then
      if ! chmod "$orig_perm" "$tmp" 2>/dev/null; then
        rm -f "$tmp"
        echo "Error: failed to enforce permissions $orig_perm on candidate file; preserving $compose_file." >&2
        exit 1
      fi
    fi

    if ! mv -f "$tmp" "$compose_file"; then
      rm -f "$tmp"
      echo "Error: failed to atomically replace $compose_file; preserving original." >&2
      exit 1
    fi

    if [ -n "$orig_perm" ]; then
      if ! chmod "$orig_perm" "$compose_file" 2>/dev/null; then
        echo "Error: failed to enforce permissions on $compose_file." >&2
        exit 1
      fi
    fi
  else
    rm -f "$tmp"
    echo "Error: failed to parse or safely upgrade Collabora overlay in $compose_file." >&2
    exit 1
  fi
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
    if printf '%s\n' "$ps_out" | grep -i "no such service" >/dev/null; then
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
  COLLABORA_WOPI_HOST_URL COLLABORA_WOPI_INTERNAL_HOST COLLABORA_WOPI_INTERNAL_PORT \
  COLLABORA_HIDE_BRANDING COLLABORA_EXTRA_PARAMS COLLABORA_BRANDING_TARGET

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

mkdir -p "$TARGET_DIR/deploy/collabora"
for asset in branding-custom.css branding-custom.js branding-pre.js; do
  if [ -f "$REPO_ROOT/deploy/collabora/$asset" ]; then
    if [ "$TARGET_DIR" != "$REPO_ROOT" ] || [ ! -f "$TARGET_DIR/deploy/collabora/$asset" ]; then
      cp "$REPO_ROOT/deploy/collabora/$asset" "$TARGET_DIR/deploy/collabora/$asset"
    fi
  fi
done

if [ ! -f "$COLLABORA_COMPOSE_FILE" ]; then
  if [ -f "$REPO_ROOT/docker-compose.collabora.yml" ]; then
    cp "$REPO_ROOT/docker-compose.collabora.yml" "$COLLABORA_COMPOSE_FILE"
  else
    echo "Error: docker-compose.collabora.yml not found." >&2
    exit 1
  fi
else
  upgrade_collabora_compose "$COLLABORA_COMPOSE_FILE" "$COMPOSE_FILE" "$ENV_FILE"
fi

emit_collabora_caddy_block() {
  cat <<'CADDY_COLLAB_EOF'
	@collabora_cool_html {
		path /collabora/browser/*/cool.html
	}
	@collabora_branding_pre {
		path /collabora/browser/*/branding-pre.js
	}
	@collabora_branding {
		path /collabora/browser/*/branding*.css /collabora/browser/*/branding*.js
	}
	handle /collabora/* {
		handle @collabora_cool_html {
			reverse_proxy server:19138 {
				header_up X-Forwarded-Proto {scheme}
				header_up X-Forwarded-Host {host}
			}
		}
		handle @collabora_branding_pre {
			reverse_proxy server:19138
		}
		handle {
			header @collabora_branding {
				match status 2xx 304
				>Cache-Control "no-cache, must-revalidate"
			}
			reverse_proxy collabora:9980 {
				header_up X-Forwarded-Proto {scheme}
				header_up X-Forwarded-Host {host}
			}
		}
	}
CADDY_COLLAB_EOF
}

if [ ! -f "$CADDY_FILE" ]; then
  {
    printf '%s {\n' "${CLEAN_DOMAIN}"
    emit_collabora_caddy_block
    printf '\treverse_proxy server:19138\n'
    printf '}\n'
  } > "$CADDY_FILE"
elif ! grep -q "handle[[:space:]]\+/collabora/\*" "$CADDY_FILE"; then
  TMP_CADDY="$(mktemp)"
  BLOCK_FILE="$(mktemp)"
  if ! emit_collabora_caddy_block > "$BLOCK_FILE" || [ ! -s "$BLOCK_FILE" ]; then
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
    echo "Error: failed to generate Collabora Caddy block for $CADDY_FILE." >&2
    exit 1
  fi
  AWK_STATUS=0
  COLLAB_BLOCK_FILE="$BLOCK_FILE" awk '
    function emit_loaded_block(    bi) {
      for (bi = 1; bi <= block_count; bi++) {
        print block_lines[bi]
      }
    }
    BEGIN {
      block_read_error = 0
      block_count = 0
      block_file = ENVIRON["COLLAB_BLOCK_FILE"]
      if (block_file == "") {
        block_read_error = 1
        exit 6
      }
      while ((rc = (getline bline < block_file)) > 0) {
        block_count++
        block_lines[block_count] = bline
      }
      close(block_file)
      if (rc < 0 || block_count == 0) {
        block_read_error = 1
        exit 6
      }
      inserted = 0
    }
    {
      trimmed = $0
      sub(/^[[:space:]]+/, "", trimmed)
      if (trimmed ~ /^reverse_proxy([[:space:]]|$)/ && trimmed ~ /19138/ && !inserted) {
        emit_loaded_block()
        inserted = 1
      }
      print $0
    }
    END {
      if (block_read_error) exit 6
      if (!inserted) exit 2
    }
  ' "$CADDY_FILE" > "$TMP_CADDY" || AWK_STATUS=$?
  if [ "$AWK_STATUS" -eq 0 ]; then
    cat "$TMP_CADDY" > "$CADDY_FILE"
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
  elif [ "$AWK_STATUS" -eq 2 ]; then
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
    echo "Error: could not locate server upstream reverse_proxy (:19138) in $CADDY_FILE." >&2
    exit 1
  else
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
    echo "Error: failed to inject /collabora/* block into $CADDY_FILE." >&2
    exit 1
  fi
else
  TMP_CADDY="$(mktemp)"
  BLOCK_FILE="$(mktemp)"
  if ! emit_collabora_caddy_block > "$BLOCK_FILE" || [ ! -s "$BLOCK_FILE" ]; then
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
    echo "Error: failed to generate Collabora Caddy block for $CADDY_FILE." >&2
    exit 1
  fi
  AWK_STATUS=0
  COLLAB_BLOCK_FILE="$BLOCK_FILE" awk '
    function emit_loaded_block(    bi) {
      for (bi = 1; bi <= block_count; bi++) {
        print block_lines[bi]
      }
    }
    function scan_caddy_line(str, state, res,    len, k, ch, prev, esc, out, delta) {
      len = length(str)
      esc = 0
      out = ""
      delta = 0
      for (k = 1; k <= len; k++) {
        ch = substr(str, k, 1)
        prev = k > 1 ? substr(str, k - 1, 1) : ""
        if (state["in_backtick"]) {
          out = out ch
          if (ch == "`") state["in_backtick"] = 0
          continue
        }
        if (state["in_dquote"]) {
          out = out ch
          if (esc) {
            esc = 0
          } else if (ch == "\\") {
            esc = 1
          } else if (ch == "\"") {
            state["in_dquote"] = 0
          }
          continue
        }
        if (ch == "#" && (k == 1 || prev ~ /[ \t]/)) {
          break
        }
        out = out ch
        if (ch == "\"") {
          state["in_dquote"] = 1
          esc = 0
        } else if (ch == "`") {
          state["in_backtick"] = 1
        } else if (ch == "{") {
          delta++
        } else if (ch == "}") {
          delta--
        }
      }
      sub(/^[[:space:]]+/, "", out)
      sub(/[[:space:]]+$/, "", out)
      res["code"] = out
      res["delta"] = delta
    }
    function is_stock_body_line(t) {
      if (t == "" || t == "}") return 1
      if (t ~ /^reverse_proxy[[:space:]]+collabora:9980([[:space:]]*\{)?$/) return 1
      if (t ~ /^header_up[[:space:]]+X-Forwarded-Proto[[:space:]]+\{scheme\}$/) return 1
      if (t ~ /^header_up[[:space:]]+X-Forwarded-Host[[:space:]]+\{host\}$/) return 1
      return 0
    }
    BEGIN {
      block_read_error = 0
      block_count = 0
      block_file = ENVIRON["COLLAB_BLOCK_FILE"]
      if (block_file == "") {
        block_read_error = 1
        exit 6
      }
      while ((rc = (getline bline < block_file)) > 0) {
        block_count++
        block_lines[block_count] = bline
      }
      close(block_file)
      if (rc < 0 || block_count == 0) {
        block_read_error = 1
        exit 6
      }
      depth = 0
      site_id = 0
      in_site = 0
      in_handle = 0
      handle_depth = 0
      handle_site = 0
      handle_start = 0
      handle_end = 0
      handle_is_stock = 1
      lex_state["in_dquote"] = 0
      lex_state["in_backtick"] = 0
      unbalanced = 0
    }
    {
      lines[NR] = $0
      raw = $0
      delete scan_res
      scan_caddy_line(raw, lex_state, scan_res)
      trimmed = scan_res["code"]
      delta = scan_res["delta"]

      if (depth == 0 && delta > 0 && trimmed != "") {
        site_id++
        in_site = 1
      }

      line_site[NR] = in_site ? site_id : 0

      if (in_site && !in_handle) {
        if (trimmed ~ /^@collabora_cool_html([[:space:]]|\{|$)/) site_has_cool[site_id] = 1
        if (trimmed ~ /^@collabora_branding_pre([[:space:]]|\{|$)/) site_has_pre[site_id] = 1
        if (trimmed ~ /^@collabora_branding([[:space:]]|\{|$)/) site_has_brand[site_id] = 1
        if (trimmed ~ /^handle[[:space:]]+\/collabora\/\*[[:space:]]*\{/) {
          in_handle = 1
          handle_depth = delta
          handle_site = site_id
          handle_start = NR
          handle_is_stock = 1
          site_handle_count[site_id]++
          if (handle_depth <= 0) {
            site_handle_start[handle_site] = handle_start
            site_handle_end[handle_site] = NR
            site_handle_stock[handle_site] = (trimmed ~ /^handle[[:space:]]+\/collabora\/\*[[:space:]]*\{[[:space:]]*reverse_proxy[[:space:]]+collabora:9980[[:space:]]*\}$/) ? 1 : 0
            in_handle = 0
            handle_depth = 0
          }
          depth += delta
          if (depth < 0) unbalanced = 1
          if (depth <= 0) { depth = 0; in_site = 0 }
          next
        }
      } else if (in_handle) {
        if (!is_stock_body_line(trimmed)) {
          handle_is_stock = 0
        }
        handle_depth += delta
        if (handle_depth <= 0) {
          handle_end = NR
          site_handle_start[handle_site] = handle_start
          site_handle_end[handle_site] = handle_end
          site_handle_stock[handle_site] = handle_is_stock
          in_handle = 0
          handle_depth = 0
        }
      }

      depth += delta
      if (depth < 0) unbalanced = 1
      if (depth <= 0) {
        depth = 0
        in_site = 0
      }
    }
    END {
      if (block_read_error) exit 6
      if (unbalanced || depth != 0 || in_handle || lex_state["in_dquote"] || lex_state["in_backtick"]) {
        exit 3
      }
      any_changed = 0
      has_custom_unmigrated = 0
      for (s = 1; s <= site_id; s++) {
        if (site_handle_count[s] == 0) continue
        already_upgraded = (site_has_cool[s] && site_has_pre[s] && site_has_brand[s])
        if (already_upgraded) continue
        if (site_handle_count[s] == 1 && site_handle_stock[s] == 1 && !site_has_cool[s] && !site_has_pre[s] && !site_has_brand[s]) {
          migrate_site[s] = 1
          any_changed = 1
        } else {
          has_custom_unmigrated = 1
        }
      }

      if (!any_changed) {
        if (has_custom_unmigrated) exit 3
        exit 4
      }

      skip_until = 0
      for (i = 1; i <= NR; i++) {
        if (i <= skip_until) continue
        s = line_site[i]
        if (s > 0 && migrate_site[s] && i == site_handle_start[s]) {
          emit_loaded_block()
          skip_until = site_handle_end[s]
          continue
        }
        print lines[i]
      }
      if (has_custom_unmigrated) exit 5
    }
  ' "$CADDY_FILE" > "$TMP_CADDY" || AWK_STATUS=$?

  if [ "$AWK_STATUS" -eq 0 ] || [ "$AWK_STATUS" -eq 5 ]; then
    cat "$TMP_CADDY" > "$CADDY_FILE"
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
    if [ "$AWK_STATUS" -eq 5 ]; then
      echo "Note: preserved custom /collabora/* handler(s) in $CADDY_FILE; merge @collabora_cool_html, @collabora_branding_pre, and @collabora_branding cache-control rules manually for custom blocks." >&2
    fi
  elif [ "$AWK_STATUS" -eq 3 ]; then
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
    echo "Note: preserved custom /collabora/* handler in $CADDY_FILE; route /collabora/browser/*/cool.html and /collabora/browser/*/branding-pre.js to server:19138 and set >Cache-Control \"no-cache, must-revalidate\" on /collabora/browser/*/branding*.{css,js} manually." >&2
  elif [ "$AWK_STATUS" -eq 4 ]; then
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
  else
    rm -f "$TMP_CADDY" "$BLOCK_FILE"
    echo "Error: failed to inspect /collabora/* block in $CADDY_FILE." >&2
    exit 1
  fi
fi

stop_and_remove_service onlyoffice -f "$COMPOSE_FILE"

upsert_env_keys "$ENV_FILE" \
  OFFICE_ENGINE collabora \
  ONLYOFFICE_ENABLED false \
  COLLABORA_ENABLED true

# Migrate/clean up any legacy toggle keys
remove_env_key "$ENV_FILE" COLLABORA_HIDE_BRANDING
remove_env_key "$ENV_FILE" COLLABORA_EXTRA_PARAMS
remove_env_key "$ENV_FILE" COLLABORA_BRANDING_TARGET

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
echo "Collabora branding & welcome dialog are disabled by default (MPL-2.0 compliant)."
