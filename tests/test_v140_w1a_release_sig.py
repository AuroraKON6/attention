"""V14-08 release signing and package-budget gate contracts. Deterministic, no network."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PUBLISH = ROOT / "scripts/publish_release.py"
BUDGET = ROOT / "scripts/check_release_budget.py"
BASELINE = ROOT / "desktop/release-budget-v130.json"
WORKFLOW = ROOT / ".github/workflows/release-desktop.yml"

# Node built-in crypto verifies the detached signature over the exact manifest bytes.
NODE_VERIFY = (
    "const{createPublicKey,verify}=require('node:crypto');const c=[];"
    "process.stdin.on('data',d=>c.push(d)).on('end',()=>{"
    "const k=createPublicKey({key:Buffer.from(process.env.PUB,'base64'),format:'der',type:'spki'});"
    "const s=Buffer.from(process.env.SIG.replace(/\\n$/,''),'base64');"
    "process.stdout.write(verify(null,Buffer.concat(c),k,s)?'1':'0');});"
)
NODE_KEYGEN = (
    "const{generateKeyPairSync}=require('node:crypto');const{publicKey,privateKey}=generateKeyPairSync('ed25519');"
    "process.stdout.write(JSON.stringify({pem:privateKey.export({type:'pkcs8',format:'pem'}),"
    "pub:publicKey.export({type:'spki',format:'der'}).toString('base64')}));"
)

# min(200 MiB, v1.3.0 baseline + 5 MiB); the Win portable ZIP keeps baseline + 5 MiB.
CAPS = {"mac-dmg": 190593339, "mac-zip": 185610393, "win-nsis": 192127001, "win-zip": 243904324}
NAMES = {
    "mac-dmg": "Attention-{v}-arm64.dmg",
    "mac-zip": "Attention-{v}-arm64-mac.zip",
    "win-nsis": "Attention-Setup-{v}-x64.exe",
    "win-zip": "Attention-{v}-x64-win.zip",
}


def _env(**extra):
    base = {k: v for k, v in os.environ.items() if not k.startswith("ATTENTION_")}
    return {**base, **extra}


@pytest.fixture(scope="module")
def test_key():
    out = subprocess.run(["node", "-e", NODE_KEYGEN], capture_output=True, check=True, text=True)
    return json.loads(out.stdout)


def _node_verify(manifest_bytes, sig_text, pub_b64):
    proc = subprocess.run(["node", "-e", NODE_VERIFY], input=manifest_bytes, capture_output=True,
                          env={**os.environ, "PUB": pub_b64, "SIG": sig_text}, check=True)
    return proc.stdout.decode() == "1"


def _dist(tmp_path, version="1.4.0"):
    dist = tmp_path / "dist"
    dist.mkdir(exist_ok=True)
    (dist / f"attention-{version}-darwin-arm64.zip").write_bytes(b"mac-package-bytes")
    return dist


def _publish_signed(tmp_path, key, version="1.4.0"):
    out = tmp_path / "updates"
    keyfile = tmp_path / "signing.pem"
    keyfile.write_text(key["pem"], encoding="utf-8")
    subprocess.run([sys.executable, str(PUBLISH), "--version", version, "--dist", str(_dist(tmp_path, version)),
                    "--updates-dir", str(out), "--signing-key-file", str(keyfile), "--require-signature"],
                   env=_env(ATTENTION_UPDATES_DIR=str(out)), check=True, cwd=tmp_path)
    return out


def test_release_workflow_excludes_clean_baseline_tags():
    text = WORKFLOW.read_text(encoding="utf-8")
    assert 'tags: ["v*", "!*-clean.*"]' in text and "tags-ignore" not in text and text.count("!contains(github.ref, '-clean.')") == 3


def test_publish_signature_verifies_and_single_byte_tamper_fails(tmp_path, test_key):
    out = _publish_signed(tmp_path, test_key)
    manifest = (out / "latest.json").read_bytes()
    sig = (out / "latest.json.sig").read_text(encoding="ascii")
    assert sig.endswith("\n") and sig.count("\n") == 1
    assert len(sig.strip()) > 0
    assert _node_verify(manifest, sig, test_key["pub"]) is True
    tampered = bytearray(manifest)
    tampered[0] ^= 0x01
    assert _node_verify(bytes(tampered), sig, test_key["pub"]) is False
    # A signature from a different key must not verify against this public key.
    other = json.loads(subprocess.run(["node", "-e", NODE_KEYGEN], capture_output=True, check=True, text=True).stdout)
    assert _node_verify(manifest, sig, other["pub"]) is False


def test_publish_without_key_stays_unsigned_and_backward_compatible(tmp_path):
    out = tmp_path / "updates"
    subprocess.run([sys.executable, str(PUBLISH), "--version", "1.4.0", "--dist", str(_dist(tmp_path)),
                    "--updates-dir", str(out)], env=_env(ATTENTION_UPDATES_DIR=str(out)), check=True, cwd=tmp_path)
    manifest = json.loads((out / "latest.json").read_text(encoding="utf-8"))
    assert manifest["version"] == "1.4.0" and manifest["mandatory"] is False
    assert not (out / "latest.json.sig").exists()


def test_require_signature_without_key_fails(tmp_path):
    out = tmp_path / "updates"
    proc = subprocess.run([sys.executable, str(PUBLISH), "--version", "1.4.0", "--dist", str(_dist(tmp_path)),
                           "--updates-dir", str(out), "--require-signature"],
                          env=_env(ATTENTION_UPDATES_DIR=str(out)), capture_output=True, text=True, cwd=tmp_path, check=False)
    assert proc.returncode != 0
    assert not (out / "latest.json").exists()


def test_sign_file_resigns_the_final_manifest(tmp_path, test_key):
    out = _publish_signed(tmp_path, test_key)
    final = tmp_path / "release"
    final.mkdir()
    manifest = json.loads((out / "latest.json").read_text(encoding="utf-8"))
    manifest["platforms"]["darwin-arm64"]["url"] = "https://example.org/Attention-1.4.0-arm64-mac.zip"
    final_bytes = (json.dumps(manifest, indent=2) + "\n").encode()
    (final / "latest.json").write_bytes(final_bytes)
    keyfile = tmp_path / "signing.pem"
    keyfile.write_text(test_key["pem"], encoding="utf-8")
    subprocess.run([sys.executable, str(PUBLISH), "--sign-file", str(final / "latest.json"),
                    "--signing-key-file", str(keyfile), "--require-signature"],
                   env=_env(), check=True, cwd=tmp_path)
    sig = (final / "latest.json.sig").read_text(encoding="ascii")
    assert _node_verify(final_bytes, sig, test_key["pub"]) is True
    # The initial manifest signature no longer matches the rewritten final bytes.
    old_sig = (out / "latest.json.sig").read_text(encoding="ascii")
    assert _node_verify(final_bytes, old_sig, test_key["pub"]) is False


def _release(tmp_path, sizes, version="1.4.0"):
    rel = tmp_path / "release"
    rel.mkdir(parents=True, exist_ok=True)
    for category, template in NAMES.items():
        path = rel / template.format(v=version)
        path.touch()
        os.truncate(path, sizes[category])
    return rel


def _budget(rel, version="1.4.0", baseline=None):
    cmd = [sys.executable, str(BUDGET), "--dist", str(rel), "--version", version]
    if baseline is not None:
        cmd += ["--baseline", str(baseline)]
    return subprocess.run(cmd, capture_output=True, text=True, cwd=rel.parent, check=False)


def test_budget_passes_at_exact_caps_and_rejects_one_byte_over(tmp_path):
    assert CAPS["win-zip"] == 243904324
    rel = _release(tmp_path, CAPS)
    ok = _budget(rel)
    assert ok.returncode == 0, ok.stderr
    over = dict(CAPS)
    over["win-zip"] += 1
    rel2 = _release(tmp_path / "over", over)
    bad = _budget(rel2)
    assert bad.returncode != 0
    assert "budget" in bad.stderr
    # Each capped category individually rejects one byte over its own limit.
    for category in NAMES:
        sizes = dict(CAPS)
        sizes[category] += 1
        relx = _release(tmp_path / ("over-" + category), sizes)
        assert _budget(relx).returncode != 0, category


def test_budget_rejects_missing_or_malformed_baseline(tmp_path):
    rel = _release(tmp_path, CAPS)
    missing = tmp_path / "missing.json"
    assert _budget(rel, baseline=missing).returncode != 0
    partial = json.loads(BASELINE.read_text(encoding="utf-8"))
    del partial["artifacts"]["Attention-1.3.0-arm64.dmg"]
    bad = tmp_path / "partial.json"
    bad.write_text(json.dumps(partial), encoding="utf-8")
    assert _budget(rel, baseline=bad).returncode != 0
    malformed = tmp_path / "malformed.json"
    malformed.write_text("{not json", encoding="utf-8")
    assert _budget(rel, baseline=malformed).returncode != 0


def test_budget_rejects_missing_artifact(tmp_path):
    rel = _release(tmp_path, CAPS)
    (rel / NAMES["win-nsis"].format(v="1.4.0")).unlink()
    assert _budget(rel).returncode != 0


def test_release_workflow_requires_signature_and_sig_upload_unconditionally():
    """CI must never silently publish an unsigned manifest when the signing secret is absent (V14-08)."""
    text = WORKFLOW.read_text(encoding="utf-8")
    assert '[ -n "$ATTENTION_RELEASE_SIGNING_KEY_PEM" ]' not in text
    assert '[ -f release/latest.json.sig ]' not in text
    lines = [line.strip() for line in text.splitlines()]
    # Initial publish and the final re-sign after the absolute-URL rewrite both require a signature.
    assert lines.count("publish_args+=(--require-signature)") == 1
    assert lines.count("python3 scripts/publish_release.py --sign-file release/latest.json --require-signature") == 1
    assert "meta=(release/latest.json release/latest.json.sig release/SHA256SUMS)" in lines
    assert "ATTENTION_RELEASE_SIGNING_KEY_PEM: ${{ secrets.ATTENTION_RELEASE_SIGNING_KEY_PEM }}" in text
    for line in text.splitlines():
        if "--require-signature" in line:
            assert "if " not in line and "&&" not in line and "[ -n" not in line
