"""HS256 signing for LiveKit and short-lived Lumina bearer tokens."""

import base64
import hmac
import json
import math
import re
import time

_USER_ID = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}")


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _signature(data: str, secret: str) -> str:
    return _b64(hmac.digest(secret.encode(), data.encode("ascii"), "sha256"))


def sign_hs256(claims: dict, secret: str) -> str:
    def encode(value):
        return _b64(json.dumps(value, separators=(",", ":"), allow_nan=False).encode())

    data = f"{encode({'alg': 'HS256', 'typ': 'JWT'})}.{encode(claims)}"
    return f"{data}.{_signature(data, secret)}"


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate member")
    return obj


def _decode(part: str) -> dict:
    raw = base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))
    obj = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    if not isinstance(obj, dict) or _b64(raw) != part:
        raise ValueError("invalid JWT segment")
    return obj


def verify_hs256(token: str, secret: str) -> str | None:
    """Return only a verified tenant id for unscoped user tokens."""
    claims = verify_scoped(token, secret, None)
    if not claims or "scope" in claims:
        return None
    return claims["sub"]


def verify_scoped(token: str, secret: str, scope: str | None, *, now: float | None = None) -> dict | None:
    """Return verified claims for an optional scope. Unsigned data is never trusted."""
    if not secret.strip() or not isinstance(token, str) or not token.isascii() or token.count(".") != 2:
        return None
    try:
        head, body, signature = token.split(".")
        if not hmac.compare_digest(_signature(f"{head}.{body}", secret), signature):
            return None
        header = _decode(head)
        if header.get("alg") != "HS256" or "crit" in header:
            return None
        claims = _decode(body)
        exp, nbf, sub = claims["exp"], claims.get("nbf", 0), claims["sub"]
        if not all(type(t) in (int, float) and math.isfinite(t) for t in (exp, nbf)):
            return None
        moment = time.time() if now is None else now
        if not (nbf <= moment < exp) or not isinstance(sub, str) or not _USER_ID.fullmatch(sub):
            return None
        if scope is not None and claims.get("scope") != scope:
            return None
        return claims
    except (ValueError, KeyError, OverflowError, RecursionError, TypeError):
        return None
