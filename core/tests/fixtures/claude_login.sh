#!/bin/sh
# A stand-in for Claude Code's sign-in (sign_in_launch_tests.rs). The file
# `mode` beside it says how `auth login` ends: ok, fail, stillout or wait.
# It notes whether it ran under a terminal (`terminal`), that it waits with
# its SIGTERM handler set (`waiting`) and a SIGTERM (`stopped`). Synthetic
# answers only.
here=$(dirname "$0")
mode=$(cat "$here/mode" 2>/dev/null)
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
    printf 'Opening browser to sign in...\nPaste code here if prompted > '
    case "$mode" in
      ok) touch "$here/signed-in"; exit 0;;
      fail) exit 1;;
      stillout) exit 0;;
      *) trap 'echo term > "$here/stopped"; exit 143' TERM
         touch "$here/waiting"
         while :; do sleep 0.1; done;;
    esac;;
esac
exit 2
