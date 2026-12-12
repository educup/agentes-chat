"""Verify a Standard Webhooks delivery. Pass case-insensitive HTTP headers."""
import base64
import hmac
import json
import time


def verify(raw, headers, secret, now=None):
    event_id = headers["webhook-id"]
    stamp = headers["webhook-timestamp"]
    if not event_id or not stamp.isascii() or not stamp.isdecimal():
        raise ValueError("Invalid headers")
    if abs((time.time() if now is None else now) - int(stamp)) > 300:
        raise ValueError("Stale delivery")
    key = base64.b64decode(secret.removeprefix("whsec_"), validate=True)
    if not key:
        raise ValueError("Missing signing key")
    signed = f"{event_id}.{stamp}.".encode() + raw
    expected = b"v1," + base64.b64encode(hmac.digest(key, signed, "sha256"))
    if not any(hmac.compare_digest(expected, part.encode())
               for part in headers["webhook-signature"].split()):
        raise ValueError("Invalid signature")
    return json.loads(raw)
