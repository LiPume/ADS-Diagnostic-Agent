"""Password-only access to the shared workbench. The edge supplies the TCP peer IP."""
import asyncio
import hashlib
import hmac
import json
import os
import secrets
import time
from collections import OrderedDict


COOKIE = "__Secure-driveguard_session"
TTL = 12 * 3600
failures = OrderedDict()


def digest(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 310000)


def encoded(password):
    salt = secrets.token_bytes(16)
    return salt.hex() + "." + digest(password, salt).hex()


async def session(scope, receive, origin):
    from starlette.requests import Request
    from starlette.responses import Response

    request = Request(scope, receive)
    headers = {"Cache-Control": "no-store"}
    stored = os.getenv("ADS_DEMO_PASSWORD_HASH", "").split(".")
    if len(stored) != 2:
        return Response(status_code=503, headers=headers)
    salt, key = (bytes.fromhex(part) for part in stored)
    now = int(time.time())

    def sign(value):
        return hmac.new(key, b"driveguard-session:" + value.encode(), hashlib.sha256).hexdigest()

    if request.method == "GET":
        value, _, signature = request.cookies.get(COOKIE, "").rpartition(".")
        expires = value.partition(".")[0]
        ok = (expires.isascii() and expires.isdigit() and len(expires) <= 11 and
              now < int(expires) <= now + TTL and signature.isascii() and
              hmac.compare_digest(signature, sign(value)))
        return Response(status_code=204 if ok else 401, headers=headers)

    if request.method != "POST" or request.headers.get("origin") != origin:
        return Response(status_code=403, headers=headers)
    if request.headers.get("content-type", "").partition(";")[0] != "application/json":
        return Response(status_code=415, headers=headers)
    body = await request.body()
    if len(body) > 1024:
        return Response(status_code=413, headers=headers)
    try:
        password = json.loads(body)["password"]
    except (ValueError, TypeError, KeyError):
        return Response(status_code=400, headers=headers)
    if not isinstance(password, str) or not 1 <= len(password) <= 256:
        return Response(status_code=400, headers=headers)
    ip = request.headers.get("x-driveguard-peer", "")
    start, attempts = failures.get(ip, (now, 0))
    if now - start >= 60:
        start, attempts = now, 0
    if attempts >= 8:
        return Response(status_code=429, headers={**headers, "Retry-After": str(max(1, start + 60 - now))})
    failures[ip] = start, attempts + 1
    failures.move_to_end(ip)
    if len(failures) > 2048:
        failures.popitem(last=False)
    if not hmac.compare_digest(await asyncio.to_thread(digest, password, salt), key):
        return Response(status_code=401, headers=headers)
    failures.pop(ip, None)
    value = f"{now + TTL}.{secrets.token_hex(16)}"
    response = Response(status_code=204, headers=headers)
    response.set_cookie(COOKIE, value + "." + sign(value), path="/driveguard/", max_age=TTL,
                        secure=True, httponly=True, samesite="strict")
    return response

if __name__ == "__main__":
    import sys
    password = sys.stdin.readline().rstrip("\r\n")
    if not 1 <= len(password) <= 256:
        raise SystemExit("Expected one nonempty password on stdin")
    print(encoded(password))
