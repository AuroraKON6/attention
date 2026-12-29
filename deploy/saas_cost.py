"""Generate §3 tables from explicit what-if inputs. Stdlib only, CNY per paid user-month."""

from argparse import ArgumentParser
from decimal import Decimal as D, ROUND_HALF_UP
from pathlib import Path

# Price, non-voice turns, import units. Voice is derived, never keyed in.
PLANS = ((39, 300, 10), (69, 900, 30), (149, 2400, 80))
# Minutes submitted to ASR, additional non-voice turns, import units.
DEMAND = {"轻度": (30, 50, 2), "中度": (120, 300, 10),
          "重度": (600, 1500, 40), "极端": (6000, 10000, 400)}

HOST, DATABASE = D(1200), D(800)
EGRESS = D("0.50")  # per GB
ASR = D("0.00033") * 60
TTS = D(2) * 300 / 10000
FLASH = (2000 * D("0.15") + 200 * D("1.5")) / 1000000
PLUS = (2000 * D("0.8") + 200 * D(2)) / 1000000
MISS = D("0.04")
FEE, STRESS_FEE, TARGET, BUFFER = D("0.006"), D("0.30"), D("0.45"), D("1.25")


def costs(usage, paid, *, strong=D("0.1"), hit=D("0.5"), tts_factor=1):
    minutes, turns, imports = usage
    llm = (3 * minutes + turns) * (FLASH * (1 - strong) + PLUS * strong)
    return (ASR * minutes, llm, TTS * minutes * tts_factor, HOST / paid,
            (D("0.5") + D("0.002") * minutes) * EGRESS, DATABASE / paid,
            MISS * imports * (1 - hit))


def margin(price, cost, fee=FEE):
    return (1 - cost / (price * (1 - fee))) * 100


def limits(plan, paid):
    price, turns, imports = plan
    fixed = sum(costs((0, 0, 0), paid))
    headroom = price * (1 - STRESS_FEE) * (1 - TARGET) - fixed
    other = PLUS * turns + MISS * imports
    unit = ASR + 3 * PLUS + TTS + D("0.002") * EGRESS
    minutes = max(0, int((headroom / BUFFER - other) // (10 * unit)) * 10)
    worst = fixed + BUFFER * (other + minutes * unit)
    return (minutes, turns, imports), worst


def fmt(value, places=2):
    return str(value.quantize(D(1).scaleb(-places), rounding=ROUND_HALF_UP))


def pct(value):
    return fmt(value, 1) + "%"


def table(headers, rows):
    def row(items):
        return "| " + " | ".join(map(str, items)) + " |"
    return "\n".join([row(headers), row(["---"] * len(headers)), *map(row, rows)])


def report(paid):
    split, matrix, caps = [], [], []
    for label, usage in DEMAND.items():
        parts = costs(usage, paid)
        split.append([label, *usage, *[fmt(x, 4) for x in parts], fmt(sum(parts), 4)])
        results = []
        for plan in PLANS:
            cap, _ = limits(plan, paid)
            served = tuple(min(d, c) for d, c in zip(usage, cap, strict=True))
            results.append(" / ".join(pct(margin(plan[0], sum(costs(u, paid)))) for u in (usage, served)))
        matrix.append([label, *results])
    for plan in PLANS:
        price, turns, imports = plan
        cap, worst = limits(plan, paid)
        expected = sum(costs(cap, paid))
        doubled = sum(costs(cap, paid, tts_factor=2))
        caps.append([price, turns, imports, cap[0] * 60, fmt(expected),
                     *[pct(margin(price, expected, f)) for f in (FEE, D("0.15"), STRESS_FEE)],
                     pct(margin(price, doubled, STRESS_FEE)), fmt(worst, 4),
                     pct(margin(price, worst, STRESS_FEE))])
    return "\n\n".join([
        f"**按 {paid} 名付费用户分摊，未限额月需求与成本（元）**",
        table("强度 V T I ASR 对话LLM TTS 主机 出网 数据库 编译 总成本".split(), split),
        "**基准渠道毛利率，左为放开用量，右为执行三项上限**",
        table(["强度", *(f"{p} 元" for p, _, _ in PLANS)], matrix),
        "**用满三项配额时的渠道与成本压力测试**",
        table("月价 T上限 I上限 voice_limit_sec 基准成本 费0.6% 费15% 费30% 费30%且TTS翻倍 压力成本 压力毛利率".split(), caps),
    ])


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--paid", type=int, default=1000, help="paid seats sharing a fixed deployment")
    parser.add_argument("--check", action="store_true", help="require the generated tables in the design")
    args = parser.parse_args()
    if args.paid <= 0:
        parser.error("--paid must be positive")
    output = report(args.paid)
    if args.check:
        doc = Path(__file__).resolve().parents[1] / "docs" / "SAAS_EVOLUTION_DESIGN.md"
        if output not in doc.read_text(encoding="utf-8"):
            raise SystemExit("FAIL: regenerate the §3 tables for these inputs")
        print("PASS: §3 cost tables match")
    else:
        print(output)
