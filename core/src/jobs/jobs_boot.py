"""What Core runs on an SSH machine for each Jobs helper call (YN-280).

The Jobs helper (remote_job.py) is too long to go as one argument of
`python3 -c` (Linux takes at most 128 KiB in one), and sending it with every
call cost each call its bytes. It is installed once by its SHA-256 instead,
as the machine session's program is (remote_service/boot.py), and this short
script, sent in its place, runs it:

- A call: stdin is the request, one JSON line. The helper installed under
  the request's data root (<root>/helpers/jobs-<sha256>.py) runs with that
  request on its stdin when it is a regular file of this user that no one
  else may write and its bytes have the expected digest; it is checked at
  each call. Otherwise nothing runs, and the reply (marked with the call's
  nonce, as the helper's) is {"status": "need_helper"}.
- An install: stdin is {"installHelper": <sha256>, "root", "replyNonce",
  "helper"}, the helper zlib-compressed and then base64, so that it is one
  JSON line as every request is. Its bytes are written to a new file,
  synced and renamed into place only when their digest is the expected one.
  Copies of other digests left more than 7 days unused are removed.

Core replaces SHA with the helper's digest. Python 3.6 syntax, the standard
library only; a python3 older than 3.6 says SyntaxError, as the helper itself
would.
"""
import base64
import binascii
import hashlib
import io
import json
import os
import re
import stat
import sys
import time
import zlib

SHA = "@SHA256@"
MARK = "YUZUNO-JOBS-REPLY "
NONCE = re.compile(r"[0-9a-f]{32}")
HEX64 = re.compile(r"[0-9a-f]{64}")
# As the helper's data_root (remote_job.py ROOT_PART).
ROOT_PART = re.compile(r"[A-Za-z0-9._-](?:[A-Za-z0-9._ -]*[A-Za-z0-9._-])?")
LIMIT = 1024 * 1024
STALE = 7 * 24 * 3600

if sys.version_info < (3, 6):
    sys.stderr.write("SyntaxError: the Jobs helper needs Python 3.6 or later\n")
    sys.exit(1)


def say(nonce, value, code=0):
    sys.stdout.write(MARK + nonce + " " + json.dumps(value) + "\n")
    sys.stdout.flush()
    sys.exit(code)


def helpers(root):
    """<root>/helpers for a data root as the helper names one, or None."""
    if not isinstance(root, str) or len(root) > 1024:
        return None
    if root.startswith("~/"):
        base, parts = os.path.expanduser("~"), root[2:].split("/")
    elif root.startswith("/"):
        base, parts = "/", root[1:].split("/")
    else:
        return None
    if not parts or any(p in (".", "..") or not ROOT_PART.fullmatch(p) for p in parts):
        return None
    return os.path.join(base, *parts, "helpers")


def private(path):
    try:
        os.mkdir(path, 0o700)
    except FileExistsError:
        pass
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise OSError("%s must be a private folder of this user, not a link" % path)


def installed(path):
    """The helper's source at `path` when it is ours and has the digest."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            return None
        data = stream.read(LIMIT + 1)
    if len(data) > LIMIT or hashlib.sha256(data).hexdigest() != SHA:
        return None
    try:
        os.utime(path)
    except OSError:
        pass
    return data


def unpack(packed):
    """The helper's bytes from an install's `helper`, at most LIMIT, or None."""
    if not isinstance(packed, str):
        return None
    try:
        inflater = zlib.decompressobj()
        body = inflater.decompress(base64.b64decode(packed.encode("ascii"), validate=True), LIMIT + 1)
    except (ValueError, UnicodeEncodeError, binascii.Error, zlib.error):
        return None
    return body if inflater.eof and len(body) <= LIMIT else None


def install(header):
    nonce = header.get("replyNonce")
    if not (isinstance(nonce, str) and NONCE.fullmatch(nonce)):
        sys.exit(3)
    folder = helpers(header.get("root"))
    if folder is None:
        say(nonce, {"error": "root must be ~/<folder> or an absolute folder of plain names"}, 3)
    body = unpack(header.get("helper"))
    if header.get("installHelper") != SHA or body is None or hashlib.sha256(body).hexdigest() != SHA:
        say(nonce, {"error": "the helper sent does not have the digest it was sent with; nothing was installed"}, 3)
    root = os.path.dirname(folder)
    if not os.path.isdir(os.path.dirname(root)):
        say(nonce, {"error": "%s does not exist; the data root's parent must exist" % os.path.dirname(root)}, 3)
    try:
        private(root)
        private(folder)
        target = os.path.join(folder, "jobs-%s.py" % SHA)
        temporary = os.path.join(folder, ".jobs-%s.%d.tmp" % (SHA[:16], os.getpid()))
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(body)
                stream.flush()
                os.fsync(stream.fileno())
            os.rename(temporary, target)
        except BaseException:
            try:
                os.unlink(temporary)
            except OSError:
                pass
            raise
        now = time.time()
        for name in os.listdir(folder):
            path = os.path.join(folder, name)
            if name.startswith("jobs-") and name.endswith(".py") and path != target:
                try:
                    if now - os.lstat(path).st_mtime > STALE:
                        os.unlink(path)
                except OSError:
                    pass
    except OSError as error:
        say(nonce, {"error": "the helper could not be installed: %s" % (error.strerror or error)}, 3)
    say(nonce, {"status": "installed", "sha256": SHA})


def main():
    data = sys.stdin.buffer.read()
    try:
        header = json.loads(data.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        header = None
    if isinstance(header, dict) and "installHelper" in header:
        install(header)
    nonce = header.get("replyNonce") if isinstance(header, dict) else None
    folder = helpers(header.get("root")) if isinstance(header, dict) else None
    source = installed(os.path.join(folder, "jobs-%s.py" % SHA)) if folder else None
    if source is None:
        if not (isinstance(nonce, str) and NONCE.fullmatch(nonce)):
            sys.exit(3)
        say(nonce, {"status": "need_helper", "sha256": SHA})
    sys.stdin = io.TextIOWrapper(io.BytesIO(data), encoding="utf-8")
    code = compile(source, "<yuzuno-jobs-helper>", "exec")
    exec(code, {"__name__": "__main__", "__builtins__": __builtins__})


main()
