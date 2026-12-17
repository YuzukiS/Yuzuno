#!/usr/bin/env python3
"""A stand-in for Codex's app-server in a ChatGPT device sign-in
(sign_in_launch_tests.rs). The file `mode` beside it says how the sign-in
goes: success, apikey, disabled, expired, denied or wait (never completes).
Its page is OpenAI's, as Codex gives it, or what the file `page` beside it
says (a page Core must not show). Each method it is asked, with the login
type or ID, goes to `calls` beside it, and so does any answer to its own
request. Synthetic values only."""
import json
import os
import sys
import time

here = os.path.dirname(os.path.abspath(__file__))
try:
    mode = open(os.path.join(here, "mode")).read().strip()
except OSError:
    mode = "success"
try:
    page = open(os.path.join(here, "page")).read().strip()
except OSError:
    page = "https://auth.openai.com/codex/device"


def note(text):
    with open(os.path.join(here, "calls"), "a") as calls:
        calls.write(text + "\n")


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


if sys.argv[1:] != ["app-server", "--stdio"]:
    sys.exit(2)
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    params = message.get("params") or {}
    if method is None:
        note("answer " + json.dumps((message.get("error") or {}).get("message")))
        continue
    if method == "account/login/start":
        note(method + " " + str(params.get("type")))
    elif method == "account/login/cancel":
        note(method + " " + str(params.get("loginId")))
    else:
        note(method)
    if method == "initialize":
        send({"id": message["id"], "result": {"userAgent": "codex-fixture/0.0"}})
    elif method == "account/login/start":
        if mode == "disabled":
            send({"id": message["id"], "error": {"code": -32600, "message":
                  "device code login is not enabled for this Codex server. Use the browser login or verify the server URL."}})
            continue
        send({"id": message["id"], "result": {"type": "chatgptDeviceCode", "loginId": "login-1",
              "userCode": "ABCD-1234", "verificationUrl": page}})
        # A request of its own, which a sign-in refuses.
        send({"id": 99, "method": "item/tool/requestUserInput", "params": {}})
        time.sleep(0.3)
        ends = {"success": (True, None), "apikey": (True, None),
                "expired": (False, "Device authorization expired; start sign-in again"),
                "denied": (False, "Device authorization was denied; start sign-in again")}
        if mode in ends:
            success, error = ends[mode]
            send({"method": "account/login/completed", "params": {"loginId": "login-1", "success": success, "error": error}})
    elif method == "account/login/cancel":
        send({"id": message["id"], "result": {"status": "canceled"}})
    elif method == "account/read":
        account = {"type": "apiKey"} if mode == "apikey" else \
            {"type": "chatgpt", "email": "someone@example.invalid", "planType": "plus"}
        send({"id": message["id"], "result": {"account": account, "requiresOpenaiAuth": True}})
