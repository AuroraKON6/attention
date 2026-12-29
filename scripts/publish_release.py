"""Publish Attention packages and atomically merge latest.json.

python scripts/publish_release.py --version 1.0.1 --dist desktop/dist --updates-dir /srv/updates --notes "..."
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

NUMBER = r"(?:0|[1-9][0-9]*)"
PRE = rf"(?:{NUMBER}|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)"
VERSION = rf"{NUMBER}\.{NUMBER}\.{NUMBER}(?:-{PRE}(?:\.{PRE})*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?"
PLATFORMS = {
    "darwin-arm64": ("zip", ("darwin-arm64", "mac-arm64", "arm64-mac", "arm64")),
    "darwin-x64": ("zip", ("darwin-x64", "mac-x64", "x64-mac", "mac")),
    "win32-x64": ("nsis", ("x64", "win32-x64", "win-x64", "")),
    "win32-x64-zip": ("zip", ("win32-x64", "win-x64", "x64-win", "win")),
}


def _packages(dist, version):
    selected = {}
    for path in dist.iterdir():
        name = path.name.lower().replace(" ", "-")
        for platform, (kind, variants) in PLATFORMS.items():
            installer = kind == "nsis"
            prefix = "attention-setup-" if installer else "attention-"
            ext = ".exe" if installer else ".zip"
            base = prefix + version.lower()
            if not any(name == base + ("-" + v if v else "") + ext for v in variants):
                continue
            if path.is_symlink() or not path.is_file() or platform in selected:
                raise ValueError(f"unsafe or duplicate package for {platform}")
            safe = version.replace("+", "_")
            target = (f"Attention-Setup-{safe}-x64.exe" if installer else
                      f"attention-{safe}-{platform.removesuffix('-zip')}.zip")
            selected[platform] = path, target, kind
    if not selected:
        raise ValueError(f"no matching Attention packages for {version}")
    return selected


@contextmanager
def _lock(root):
    # Serialize independent Mac and Windows publishers. OS releases the lock on crash.
    lock = root / ".publish.lock"
    if lock.is_symlink():
        raise ValueError("unsafe lock path")
    with lock.open("a+b") as fp:
        if os.name == "nt":
            import msvcrt
            fp.seek(0)
            msvcrt.locking(fp.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(fp, fcntl.LOCK_EX)
        yield


@contextmanager
def _staged(root):
    # Same filesystem as files/ and latest.json. Partial files are never served.
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as stream:
        path = Path(stream.name)
        try:
            yield stream, path
        finally:
            stream.close()
            path.unlink(missing_ok=True)


def _copy(source, dest, kind):
    digest = hashlib.sha256()
    with _staged(dest.parent.parent) as (stream, staged):
        with source.open("rb") as src:
            while chunk := src.read(1 << 20):
                digest.update(chunk)
                stream.write(chunk)
        size = stream.tell()
        if not size or dest.is_symlink():
            raise ValueError(f"empty package or unsafe destination: {dest.name}")
        stream.flush()
        os.fsync(stream.fileno())
        stream.close()
        if dest.exists():
            with dest.open("rb") as previous:
                if hashlib.file_digest(previous, "sha256").digest() != digest.digest():
                    raise ValueError(f"{dest.name} already exists with different bytes, bump the version")
        else:
            os.replace(staged, dest)
    return {"url": "files/" + dest.name, "sha256": digest.hexdigest(), "size": size, "kind": kind}


def _existing(path):
    if path.is_symlink():
        raise ValueError("unsafe manifest")
    if not path.exists():
        return {}
    manifest = json.loads(path.read_text(encoding="utf-8"))
    platforms = manifest["platforms"]
    for platform, item in platforms.items():
        link = item["url"]
        url = urlsplit(link)
        remote = url.scheme in ("http", "https") and url.hostname and url.username is None
        if (not remote and not re.fullmatch(r"files/[A-Za-z0-9._-]+", link)
                or url.path.split("/")[-1] in (".", "..") or "\\" in link or re.search(r"[\s\x00-\x1f]", link)
                or not re.fullmatch(r"[a-fA-F0-9]{64}", item["sha256"])
                or type(item["size"]) is not int or item["size"] <= 0
                or item["kind"] not in ("zip", "nsis")):
            raise ValueError(f"invalid existing entry for {platform}")
    return platforms


def _sign_manifest(manifest_bytes, key_pem):
    """Ed25519-sign the exact final manifest bytes via Node's built-in crypto.

    The private key is passed through the subprocess environment (never argv) and the
    manifest through stdin, so neither appears in the process list. Returns the detached
    ASCII signature: Base64 of the 64-byte signature plus a single trailing LF.
    """
    script = (
        "const{createPrivateKey,sign}=require('node:crypto');const c=[];"
        "process.stdin.on('data',d=>c.push(d)).on('end',()=>{"
        "const k=createPrivateKey(process.env.ATTENTION_SIGNING_KEY_PEM);"
        "process.stdout.write(sign(null,Buffer.concat(c),k).toString('base64'));});"
    )
    proc = subprocess.run(["node", "-e", script], input=manifest_bytes, capture_output=True,
                          env={**os.environ, "ATTENTION_SIGNING_KEY_PEM": key_pem}, check=True)
    return proc.stdout.decode("ascii").strip() + "\n"


def _resolve_signing_key(signing_key_file, require_signature):
    key_pem = os.environ.get("ATTENTION_RELEASE_SIGNING_KEY_PEM") or None
    if signing_key_file is not None:
        key_pem = Path(signing_key_file).read_text(encoding="utf-8")
    if require_signature and not key_pem:
        raise ValueError("--require-signature needs --signing-key-file or ATTENTION_RELEASE_SIGNING_KEY_PEM")
    return key_pem


def _write_atomic(root, name, data):
    with _staged(root) as (stream, staged):
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
        stream.close()
        os.replace(staged, root / name)


def sign_file(manifest_path, key_pem):
    """Sign an already-serialized manifest (e.g. the workflow's final release/latest.json)."""
    if not key_pem:
        raise ValueError("signing requires a private key")
    manifest_path = Path(manifest_path)
    if manifest_path.is_symlink():
        raise ValueError("unsafe manifest")
    sig_text = _sign_manifest(manifest_path.read_bytes(), key_pem)
    root = manifest_path.parent.resolve(strict=True)
    _write_atomic(root, manifest_path.name + ".sig", sig_text.encode("ascii"))
    return root / (manifest_path.name + ".sig")


def publish(dist, updates, version, notes, min_version=None, mandatory=False, mandatory_reason="",
            *, signing_key_pem=None, require_signature=False):
    if require_signature and not signing_key_pem:
        raise ValueError("--require-signature needs a signing key")
    if not re.fullmatch(VERSION, version):
        raise ValueError("version must be SemVer")
    if min_version is not None and (not isinstance(min_version, str) or not re.fullmatch(VERSION, min_version)):
        raise ValueError("min_version must be SemVer")
    if not isinstance(mandatory, bool):
        raise ValueError("mandatory must be a boolean")  # noqa: TRY004 - CLI error contract uses ValueError
    packages = _packages(dist, version)
    updates.mkdir(parents=True, exist_ok=True)
    root = updates.resolve(strict=True)
    files = root / "files"
    latest = root / "latest.json"
    with _lock(root):
        files.mkdir(exist_ok=True)
        if files.resolve(strict=True) != files or files.stat().st_dev != root.stat().st_dev:
            raise ValueError("unsafe files directory")
        platforms = _existing(latest)
        for platform, (source, filename, kind) in packages.items():
            platforms[platform] = _copy(source, files / filename, kind)
        stamp = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        manifest = {"version": version, "notes": notes, "pub_date": stamp}
        if min_version:
            manifest["min_version"] = min_version
        manifest["mandatory"] = mandatory
        if mandatory_reason:
            manifest["mandatory_reason"] = mandatory_reason
        manifest["platforms"] = platforms
        manifest_bytes = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode()
        # Sign the exact bytes that will land on disk; a signing failure aborts before the
        # manifest is replaced so an unsigned manifest is never published when required.
        sig_text = _sign_manifest(manifest_bytes, signing_key_pem) if signing_key_pem else None
        _write_atomic(root, "latest.json", manifest_bytes)
        if sig_text is not None:
            _write_atomic(root, "latest.json.sig", sig_text.encode("ascii"))
    return latest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", default=None)
    parser.add_argument("--notes", default="")
    parser.add_argument("--min-version", default=None)
    parser.add_argument("--mandatory", action="store_true")
    parser.add_argument("--mandatory-reason", default="")
    parser.add_argument("--dist", "--dist-dir", "--artifacts-dir", type=Path, default=Path("desktop/dist"))
    parser.add_argument("--updates-dir", "--out", type=Path, default=os.getenv("ATTENTION_UPDATES_DIR") or None)
    parser.add_argument("--signing-key-file", type=Path, default=None,
                        help="PEM Ed25519 private key used to sign the final latest.json bytes")
    parser.add_argument("--require-signature", action="store_true",
                        help="fail unless a signing key is configured and latest.json.sig is produced")
    parser.add_argument("--sign-file", type=Path, default=None,
                        help="sign an already-serialized manifest in place (workflow final URL rewrite)")
    args = parser.parse_args()
    try:
        key_pem = _resolve_signing_key(args.signing_key_file, args.require_signature)
        if args.sign_file is not None:
            if not key_pem:
                parser.error("--sign-file needs --signing-key-file or ATTENTION_RELEASE_SIGNING_KEY_PEM")
            print(sign_file(args.sign_file, key_pem))
            return
        if not args.version:
            parser.error("--version is required")
        if not args.updates_dir:
            parser.error("specify --updates-dir or ATTENTION_UPDATES_DIR")
        print(publish(args.dist, args.updates_dir, args.version, args.notes,
                       args.min_version, args.mandatory, args.mandatory_reason,
                       signing_key_pem=key_pem, require_signature=args.require_signature))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
