"""Fail the release when an installer exceeds its v1.3.0 byte budget.

python scripts/check_release_budget.py --dist release --version 1.4.0

Mac DMG / Mac ZIP / Win NSIS cap at min(200 MiB, same-kind v1.3.0 baseline + 5 MiB).
The Win portable ZIP baseline already exceeds 200 MiB, so its hard cap is baseline + 5 MiB.
A missing baseline, malformed baseline, missing artifact or over-limit byte count exits
non-zero. This is independent of the downloader's 1 GiB transfer ceiling.
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIB = 1024 * 1024
HARD_CAP = 200 * MIB
GROWTH = 5 * MIB

# (category, artifact name template, whether the 200 MiB hard cap applies)
CATEGORIES = [
    ("mac-dmg", "Attention-{v}-arm64.dmg", True),
    ("mac-zip", "Attention-{v}-arm64-mac.zip", True),
    ("win-nsis", "Attention-Setup-{v}-x64.exe", True),
    ("win-zip", "Attention-{v}-x64-win.zip", False),
]


def _load_baseline(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("baseline must be a JSON object")  # noqa: TRY004 - CLI error contract uses ValueError
    version = data.get("baseline_version")
    artifacts = data.get("artifacts")
    if not isinstance(version, str) or not version:
        raise ValueError("baseline_version must be a non-empty string")
    if not isinstance(artifacts, dict):
        raise ValueError("baseline artifacts must be an object")  # noqa: TRY004 - CLI error contract uses ValueError
    for _, template, _ in CATEGORIES:
        name = template.format(v=version)
        size = artifacts.get(name)
        if type(size) is not int or size <= 0:
            raise ValueError(f"baseline missing or invalid for {name}")
    return version, artifacts


def evaluate(dist, version, baseline_path):
    """Return a list of (category, name, size, cap) rows; raise ValueError on any failure."""
    baseline_version, artifacts = _load_baseline(baseline_path)
    dist = Path(dist)
    rows = []
    for category, template, capped in CATEGORIES:
        name = template.format(v=version)
        base = artifacts[template.format(v=baseline_version)]
        cap = min(HARD_CAP, base + GROWTH) if capped else base + GROWTH
        path = dist / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"missing release artifact: {name}")
        size = path.stat().st_size
        if size <= 0:
            raise ValueError(f"empty release artifact: {name}")
        if size > cap:
            raise ValueError(f"{name} is {size} bytes, over the {cap} byte budget ({category})")
        rows.append((category, name, size, cap))
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", "--release-dir", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--baseline", type=Path, default=ROOT / "desktop/release-budget-v130.json")
    args = parser.parse_args()
    try:
        rows = evaluate(args.dist, args.version, args.baseline)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f"release budget check failed: {exc}", file=sys.stderr)
        return 1
    for category, name, size, cap in rows:
        print(f"ok {category}: {name} {size} <= {cap}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
