#!/usr/bin/env bash
# Run with bash test/preprod-readiness.sh. No credentials, connection or real sleep.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export TMPDIR="$tmp"
sed -n '/^          set -euo pipefail$/,$p' .github/workflows/preprod-pterodactyl.yml \
  | sed 's/^          //' > "$tmp/restart.sh"
bash -n "$tmp/restart.sh"

export PTERO_URL=https://offline.invalid PTERO_TARGET_SERVER_ID=test PTERO_CLIENT_API_KEY=offline
export EXPECTED_BUILD_SHA=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
sleep() { if [ "$1" = 0.5 ]; then touch "$tmp/reread"; fi; }
node() {
  if [ "$#" -gt 1 ]; then command node "$@"; return; fi
  # The WebSocket transport is a stub. Its module must still parse.
  command node --check --input-type=module || return 1
  [ "$scenario" = socket ]
}
curl() {
  local url='' out='' form='' arg
  while [ "$#" -gt 0 ]; do
    arg=$1
    shift
    case "$arg" in
      https://offline.invalid/*) url=$arg ;;
      --output) out=$1; shift ;;
      --data-urlencode|--data) form=$1; shift ;;
    esac
  done
  local path="${url##*/}"
  echo "$path" >> "$tmp/requests"
  case "$path" in
    resources)
      local uptime=9000
      if [ -f "$tmp/restarted" ] && [ "$scenario" != unchanged ]; then uptime=1000; fi
      printf '{"attributes":{"current_state":"running","resources":{"uptime":%s}}}' "$uptime" > "$out" ;;
    power) touch "$tmp/restarted"; printf 204 ;;
    startup)
      if [ "$scenario" = setup ] && [ ! -f "$tmp/socket" ]; then return 1; fi
      printf '{"data":[{"attributes":{"env_variable":"DATA_DIR","default_value":"./data"}}]}' > "$out" ;;
    command)
      if [[ "$form" != *lolbot:clear-console* ]]; then
        local challenge
        challenge="$(jq -er '.command | capture("^lolbot:ready (?<value>[0-9a-f]{64})$").value' <<< "$form")" || return 1
        printf '%s' "$challenge" > "$tmp/challenge"
        echo ready >> "$tmp/requests"
      fi
      printf 204 ;;
    contents)
      [ "$form" = 'file=/data/runtime-readiness.json' ] || return 1
      local build=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa expires=4102444800000 ready=true
      local challenge
      challenge="$(cat "$tmp/challenge")" || return 1
      case "$scenario" in
        delayed) if [ ! -f "$tmp/reread" ]; then printf 404; return; fi ;;
        socket|wrong) build=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ;;
        expired) expires=1 ;;
        notready) ready=false ;;
        replay) challenge=stale ;;
        retry) [ -f "$tmp/socket" ] || return 1 ;;
      esac
      printf '{"schemaVersion":1,"challenge":"%s","buildSha":"%s","discordReady":%s,"generatedAt":"2027-01-01T00:00:00Z","expiresAtMs":%s}' \
        "$challenge" "$build" "$ready" "$expires" > "$out"
      printf 200 ;;
    websocket)
      touch "$tmp/socket"
      printf '{"data":{"socket":"wss://offline.invalid","token":"offline"}}' > "$out" ;;
    *) return 1 ;;
  esac
}

for scenario in fast delayed socket retry setup wrong expired notready replay unchanged; do
  rm -f "$tmp/requests" "$tmp/restarted" "$tmp/socket" "$tmp/reread" "$tmp/challenge"
  status=0
  # Running the subshell outside an if-condition keeps errexit enabled in the step.
  set +e
  (source "$tmp/restart.sh") > "$tmp/output" 2>&1
  status=$?
  set -e
  test "$(grep -c '^power$' "$tmp/requests")" = 1
  case "$scenario" in
    fast) test "$status" = 0 && test ! -f "$tmp/socket" && test "$(grep -c '^contents$' "$tmp/requests")" = 1 || exit 1 ;;
    delayed)
      test "$status" = 0
      test ! -f "$tmp/socket"
      test "$(grep -c '^contents$' "$tmp/requests")" = 2
      test "$(grep -c '^ready$' "$tmp/requests")" = 1 ;;
    socket) test "$status" = 0 && test -f "$tmp/socket" && test "$(grep -c '^ready$' "$tmp/requests")" = 1 || exit 1 ;;
    retry|setup) test "$status" = 0 && test -f "$tmp/socket" || exit 1 ;;
    unchanged) test "$status" != 0 && test ! -f "$tmp/socket" && ! grep -q '^startup$' "$tmp/requests" || exit 1 ;;
    *)
      test "$status" != 0
      test -f "$tmp/socket"
      test "$(grep -c '^ready$' "$tmp/requests")" = 30
      test "$(grep -c '^contents$' "$tmp/requests")" = 31 ;;
  esac
  echo "PASS $scenario"
done
