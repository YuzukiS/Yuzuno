#!/bin/sh
# A stand-in for Claude Code's sign-in (sign_in_launch_tests.rs), printing
# what 2.1.337 prints: its link as a hyperlink, then its prompt for a code.
# The file `mode` beside it says how `auth login` goes:
# - ok: signed in at once, as by a browser on this machine; stillout: ends
#   still signed out; fail: exit 1; wait: waits for a SIGTERM;
# - code: takes a code typed at its prompt, as 2.1.337 does. One without a
#   `#` is asked for again, as is the first one while `incomplete` exists.
#   The code in `accept` signs in; the one in `expired` is refused as
#   expired; any other is refused. Each refusal repeats the code, so a test
#   sees it is not passed on.
# - back: signed in once `returned` exists, as when the browser it opened
#   came back to it; refused if it holds `refused`. With `listen` (a port),
#   a process of its own holds that port on 127.0.0.1 meanwhile (on ::1
#   instead if `listen-at` holds ::1; noted as `listening`), as 2.1.337's
#   listener does, let go once it came back; a stop ends it with the CLI's
#   process group.
# `page` replaces its link. `back` holds the link it gives its BROWSER first,
# as 2.1.337 does with the link that returns to it; with `order` holding
# `early`, a second before printing its link, and with `late`, half a second
# after its prompt for a code. It notes whether it ran
# under a terminal (`terminal`), its BROWSER (`browser`), its
# CLAUDE_CONFIG_DIR (`config`), that it waits with
# its SIGTERM handler set (`waiting`), the code it was given (`code`) and a
# SIGTERM (`stopped`). Synthetic answers.
here=$(dirname "$0")
mode=$(cat "$here/mode" 2>/dev/null)
page=$(cat "$here/page" 2>/dev/null || echo "https://claude.ai/oauth/authorize?z-SyntheticChallenge0123456789abcdefghijklmnopq")
again() {
  printf "That doesn't look like the full code. Copy all of it, including the # in the middle.\r\nPaste code here if prompted > "
}
case "$1 $2" in
  "auth status")
    if [ -f "$here/signed-in" ]; then
      echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"someone@example.invalid","orgName":"Example Org"}'
    else
      echo '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'
    fi
    exit 0;;
  "auth login")
    if [ -t 0 ] && [ -t 1 ]; then echo tty > "$here/terminal"; else echo none > "$here/terminal"; fi
    printf '%s\n' "$BROWSER" > "$here/browser"
    printf '%s\n' "${CLAUDE_CONFIG_DIR:-}" > "$here/config"
    order=$(cat "$here/order" 2>/dev/null)
    browse() { if [ -f "$here/back" ] && [ -n "$BROWSER" ]; then "$BROWSER" "$(cat "$here/back")"; fi; }
    if [ "$order" != late ]; then browse; fi
    if [ "$order" = early ]; then sleep 1; fi
    printf 'Opening browser to sign in\342\200\246\r\nIf the browser didn'"'"'t open, visit:\r\n'
    printf '\033]8;;%s\007\033[94m%s\033[39m\033]8;;\007\r\n' "$page" "$page"
    printf 'Paste code here if prompted > '
    if [ "$order" = late ]; then sleep 0.5; browse; fi
    case "$mode" in
      ok) touch "$here/signed-in"; printf '\r\nLogin successful.\r\n'; exit 0;;
      back)
        trap 'echo term > "$here/stopped"; exit 143' TERM
        held=
        if [ -f "$here/listen" ]; then
          python3 -c 'import socket, sys, time
s = socket.socket(socket.AF_INET6 if sys.argv[3] == "::1" else socket.AF_INET)
s.bind((sys.argv[3], int(sys.argv[1])))
s.listen(1)
open(sys.argv[2], "w").close()
time.sleep(600)' "$(cat "$here/listen")" "$here/listening" "$(cat "$here/listen-at" 2>/dev/null || echo 127.0.0.1)" &
          held=$!
          tries=0
          while [ ! -f "$here/listening" ] && [ "$tries" -lt 100 ]; do sleep 0.05; tries=$((tries + 1)); done
        fi
        touch "$here/waiting"
        while [ ! -f "$here/returned" ]; do sleep 0.1; done
        if [ -n "$held" ]; then kill "$held"; fi
        if [ "$(cat "$here/returned")" = refused ]; then
          printf "\r\nCouldn't log in: Invalid state parameter\r\n"
          exit 1
        fi
        touch "$here/signed-in"
        printf '\r\nLogin successful.\r\n'
        exit 0;;
      fail) exit 1;;
      stillout) exit 0;;
      code)
        trap 'echo term > "$here/stopped"; exit 143' TERM
        touch "$here/waiting"
        while IFS= read -r line; do
          line=$(printf '%s' "$line" | tr -d '\r')
          case "$line" in
            *'#'*) ;;
            *) again; continue;;
          esac
          if [ -f "$here/incomplete" ]; then
            rm -f "$here/incomplete"
            again
            continue
          fi
          printf '%s\n' "$line" > "$here/code"
          printf 'Signing in\342\200\246\r\n'
          if [ "$line" = "$(cat "$here/accept" 2>/dev/null)" ]; then
            touch "$here/signed-in"
            printf 'Login successful.\r\n'
            exit 0
          fi
          if [ "$line" = "$(cat "$here/expired" 2>/dev/null)" ]; then
            printf "Couldn't log in: Authorization code %s has expired\r\n" "$line"
          else
            printf "Couldn't log in: Invalid authorization code %s\r\n" "$line"
          fi
          exit 1
        done
        exit 1;;
      *) trap 'echo term > "$here/stopped"; exit 143' TERM
         touch "$here/waiting"
         while :; do sleep 0.1; done;;
    esac;;
esac
exit 2
