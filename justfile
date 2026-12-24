set dotenv-load := true
set shell := ["bash", "--login", "-e", "-o", "pipefail", "-c"]

obs_port := env_var_or_default("OBS_PORT", "43190")
obs_token := env_var_or_default("OBS_AUTH_TOKEN", "devtoken")
obs_url := env_var_or_default("OBS_SERVER_URL", "http://127.0.0.1:" + obs_port)
steelman_port := env_var_or_default("STEELMAN_PORT", "45210")
steelman_web_port := env_var_or_default("STEELMAN_WEB_PORT", "51730")
steelman_api_target := env_var_or_default("STEELMAN_API_TARGET", "http://127.0.0.1:" + steelman_port)
agent_pool := env_var_or_default("OBS_POOL", "manual-agent")
agent_tag := env_var_or_default("OBS_TAG", "just-agent")
agent_name := env_var_or_default("OBS_NAME", "just-agent")
# The --o-* flags belong to the observability extension, so every recipe that
# passes one must load it; pi rejects them as unknown options otherwise.
obs_ext := justfile_directory() + "/extension/pi-observability.ts"
pi_obs := 'OBS_AUTH_TOKEN="' + obs_token + '" OBS_SERVER_URL="' + obs_url + '" pi -e "' + obs_ext + '"'

# List available project commands
default:
  @just --list

# Clear a listener from a pinned project port (private helper used by the services)
_clear-port port name:
  @pids="$(lsof -tiTCP:{{port}} -sTCP:LISTEN 2>/dev/null || true)"; \
  if [ -n "$pids" ]; then \
    echo "Clearing {{name}} port {{port}}: $pids"; \
    kill -TERM $pids 2>/dev/null || true; \
    for _ in $(seq 1 30); do \
      sleep 0.1; \
      pids="$(lsof -tiTCP:{{port}} -sTCP:LISTEN 2>/dev/null || true)"; \
      [ -z "$pids" ] && exit 0; \
    done; \
    echo "Force-clearing {{name}} port {{port}}: $pids"; \
    kill -KILL $pids 2>/dev/null || true; \
  fi

# ═══════════════════════════════════════════════════════════════════════════
#  OBSERVABILITY  —  the telemetry server (+ full-stack launcher)
# ═══════════════════════════════════════════════════════════════════════════

# Boot the observability server only
obs:
  @just _clear-port "{{obs_port}}" observability
  @cd apps/observability && OBS_AUTH_TOKEN="{{obs_token}}" OBS_PORT="{{obs_port}}" bun server.ts

# Boot observability + Steelman backend + Steelman web together. Pass `watch` to auto-restart the backend on save.
all watch="0":
  #!/usr/bin/env bash
  set -euo pipefail
  obs_port="${OBS_PORT:-43190}"
  obs_token="${OBS_AUTH_TOKEN:-devtoken}"
  obs_url="${OBS_SERVER_URL:-http://127.0.0.1:${obs_port}}"
  app_port="${STEELMAN_PORT:-45210}"
  web_port="${STEELMAN_WEB_PORT:-51730}"
  api_target="${STEELMAN_API_TARGET:-http://127.0.0.1:${app_port}}"
  watch_flag=""
  case "{{watch}}" in 1|true|watch|--watch|-w) watch_flag="--watch" ;; esac

  clear_port() {
    local port="$1" name="$2" pids
    pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
    if [[ -n "$pids" ]]; then
      echo "Clearing ${name} port ${port}: ${pids}"
      kill -TERM $pids 2>/dev/null || true
      for _ in $(seq 1 30); do
        sleep 0.1
        pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
        [[ -z "$pids" ]] && return 0
      done
      echo "Force-clearing ${name} port ${port}: ${pids}"
      kill -KILL $pids 2>/dev/null || true
    fi
  }

  wait_for_url() {
    local url="$1" name="$2"
    for _ in $(seq 1 100); do
      if curl -sf "$url" >/dev/null 2>&1; then
        echo "✓ ${name}: ${url}"
        return 0
      fi
      sleep 0.2
    done
    echo "✗ timed out waiting for ${name}: ${url}" >&2
    return 1
  }

  cleanup() {
    echo
    echo "Shutting down services started by just all..."
    kill "${web_pid:-}" "${app_pid:-}" "${obs_pid:-}" 2>/dev/null || true
    wait "${web_pid:-}" "${app_pid:-}" "${obs_pid:-}" 2>/dev/null || true
  }
  stop_cleanly() {
    trap - EXIT INT TERM
    cleanup
    exit 0
  }
  trap cleanup EXIT
  trap stop_cleanly INT TERM

  clear_port "$obs_port" "observability"
  clear_port "$app_port" "steelman backend"
  clear_port "$web_port" "steelman web"

  echo "Starting observability on http://127.0.0.1:${obs_port}"
  (cd apps/observability && exec env OBS_AUTH_TOKEN="$obs_token" OBS_PORT="$obs_port" bun server.ts) &
  obs_pid=$!
  wait_for_url "http://127.0.0.1:${obs_port}/health" "observability"

  echo "Starting Steelman backend in real Pi mode${watch_flag:+ (watch)} on http://127.0.0.1:${app_port}"
  (cd apps/steelman/server && exec env OBS_AUTH_TOKEN="$obs_token" OBS_SERVER_URL="$obs_url" STEELMAN_PORT="$app_port" bun $watch_flag src/server.ts) &
  app_pid=$!
  wait_for_url "http://127.0.0.1:${app_port}/health" "steelman backend"

  echo "Starting Steelman web on http://127.0.0.1:${web_port}"
  (cd apps/steelman/web && { [ -d node_modules ] || bun install; } && exec env STEELMAN_API_TARGET="$api_target" bunx vite --host 127.0.0.1 --port "$web_port" --strictPort) &
  web_pid=$!
  wait_for_url "http://127.0.0.1:${web_port}" "steelman web"

  echo
  echo "All services are up:"
  echo "  observability: http://127.0.0.1:${obs_port}/?token=${obs_token}"
  echo "  steelman web:  http://127.0.0.1:${web_port}"
  echo "  steelman API:  http://127.0.0.1:${app_port}"
  echo
  echo "Press Ctrl-C to stop only these service PIDs: ${obs_pid}, ${app_pid}, ${web_pid}"
  while true; do
    for pid in "$obs_pid" "$app_pid" "$web_pid"; do
      if ! kill -0 "$pid" 2>/dev/null; then
        echo "Service PID ${pid} exited; stopping the remaining services." >&2
        exit 1
      fi
    done
    sleep 1
  done

# ═══════════════════════════════════════════════════════════════════════════
#  STEELMAN  —  the product app services (backend + web)
# ═══════════════════════════════════════════════════════════════════════════

# Boot the Steelman backend only in real Pi RPC mode
steelman-server:
  @just _clear-port "{{steelman_port}}" steelman-api
  @cd apps/steelman/server && OBS_AUTH_TOKEN="{{obs_token}}" OBS_SERVER_URL="{{obs_url}}" STEELMAN_PORT="{{steelman_port}}" bun src/server.ts

# Boot the Steelman backend in real Pi RPC mode with auto-restart on file changes
steelman-server-watch:
  @just _clear-port "{{steelman_port}}" steelman-api
  @cd apps/steelman/server && OBS_AUTH_TOKEN="{{obs_token}}" OBS_SERVER_URL="{{obs_url}}" STEELMAN_PORT="{{steelman_port}}" bun --watch src/server.ts

# Boot the Steelman Vite frontend only
steelman-web:
  @just _clear-port "{{steelman_web_port}}" steelman-web
  @cd apps/steelman/web && { [ -d node_modules ] || bun install; } && STEELMAN_API_TARGET="{{steelman_api_target}}" bunx vite --host 127.0.0.1 --port "{{steelman_web_port}}" --strictPort

# ═══════════════════════════════════════════════════════════════════════════
#  AGENTS  —  launch Pi agents
# ═══════════════════════════════════════════════════════════════════════════

# Boot an interactive Pi coding agent with the observability extension. Start `just all` or `just obs` first.
agent:
  @{{pi_obs}} --o-pool "{{agent_pool}}" --o-tag "{{agent_tag}}" --o-name "{{agent_name}}"

# Generate specs for Steelman artifacts via the /spec skill
specagent:
  {{pi_obs}} "/spec prompts/steelman1.txt" --o-name specagent

# Generate HTML specs for Steelman artifacts via the /htmlspec skill
htmlagent:
  {{pi_obs}} "/htmlspec prompts/steelman1.txt" --o-name htmlagent

# Generate HTML specs for Steelman artifacts via the /htmlspec skill (alt entry point)
htmlvspec:
  {{pi_obs}} "/htmlspec prompts/steelman1.txt" --o-name htmlvspec

# Ping the /spec slash command with a trivial prompt (smoke test for the spec skill)
specping:
  {{pi_obs}} "ping" --o-name md-plan

# Ping the /htmlspec slash command with a trivial prompt (smoke test for the htmlspec skill)
htmlping:
  {{pi_obs}} "ping" --o-name html-plan

# Ping the /vspec slash command with a trivial prompt (smoke test for the vspec skill)
htmlvping:
  {{pi_obs}} "ping" --o-name v-plan

# ═══════════════════════════════════════════════════════════════════════════
#  EXTRA  —  build, validate, backup
# ═══════════════════════════════════════════════════════════════════════════

# Build the Steelman frontend
build-steelman-web:
  @cd apps/steelman/web && { [ -d node_modules ] || bun install; } && bun run build

# Run validation for the Steelman real backend
validate-steelman:
  @STEELMAN_PORT="{{steelman_port}}" bun apps/steelman/scripts/validate-steelman.ts

# Run the regression suite (server, extension, Steelman backend, and browser UI tests)
test:
  @bun test tests/

# Create a timestamped, consistent backup of the active SQLite database (safe while the server is running)
backup:
  @bun scripts/backup-db.ts
