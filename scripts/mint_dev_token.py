"""Print a short-lived debugging token. Set LUMINA_JWT_SECRET in the environment."""

import argparse
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lumina.tokens import sign_hs256, verify_hs256


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sub", help="Lumina user ID")
    parser.add_argument("--ttl", type=int, default=900, help="seconds, 1–3600 (default 900)")
    args = parser.parse_args()
    secret = os.getenv("LUMINA_JWT_SECRET", "")
    if not secret.strip():
        parser.error("set LUMINA_JWT_SECRET")
    if not 1 <= args.ttl <= 3600:
        parser.error("--ttl must be 1–3600 seconds")
    token = sign_hs256({"sub": args.sub, "exp": time.time() + args.ttl}, secret)
    if verify_hs256(token, secret) is None:
        parser.error("invalid user ID")
    print(token)


if __name__ == "__main__":
    main()
