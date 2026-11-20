#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把官方「报考比两端名单」转成引擎能读的结构。

为什么需要这个工具：
  2027 年度报名期，官方只在 11-02～11-04 公布过「全部职位的人数」，
  11-05 起改发**只有两端**的名单（报考比 <1:5、>1:200），而且**不含具体人数**。
  也就是说 11-04 18:00 之后，中间段岗位的数字官方再也没公开过。
  这份两端名单是最后一份官方数据，虽然只有区间，但能回答
  「这个岗位到最后到底是冷还是热」——不导入就等于整段丢弃。

产物：data/apply/<YYYYMMDD_HHMM>_bands.json
  {
    "at": "2026-11-06 09:00",
    "label": "...",
    "source": "...",
    "below5":  ["职位代码", ...],
    "above200": ["职位代码", ...]
  }

用法：
    python tools/import_final_bands.py <xlsx> --at "2026-11-06 09:00"
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
APPLY_DIR = ROOT / "data" / "apply"

sys.stdout.reconfigure(encoding="utf-8")

# 中公那两个 sheet 的名字是「低于1v5职位」「超过1v200职位」，
# 但别的机构措辞可能不同，按关键词认表而不是按名字
SHEET_HINTS = [("below5", ("1v5", "1:5", "低于")), ("above200", ("1v200", "1:200", "超过"))]


def pick_sheets(path: Path) -> dict[str, str]:
    xl = pd.ExcelFile(path)
    out: dict[str, str] = {}
    for name in xl.sheet_names:
        low = name.replace("：", ":").replace("／", "/").lower()
        for key, hints in SHEET_HINTS:
            if key in out:
                continue
            if any(h.lower() in low for h in hints):
                out[key] = name
    missing = [k for k in ("below5", "above200") if k not in out]
    if missing:
        raise SystemExit(f"认不出这两个工作表，页面里的表名是：{xl.sheet_names}")
    return out


def read_codes(path: Path, sheet: str) -> list[str]:
    df = pd.read_excel(path, sheet_name=sheet, header=0)
    df.columns = [str(c).replace("\n", "").strip() for c in df.columns]
    col = next((c for c in df.columns if "职位代码" in c), None)
    if col is None:
        raise SystemExit(f"「{sheet}」里找不到「职位代码」列，实际列：{list(df.columns)}")
    codes = [str(x).strip() for x in df[col].tolist() if str(x).strip() and str(x).strip() != "nan"]
    # 去重保序：官方名单理论上不重复，重复说明抓取时翻页重叠了
    seen, uniq = set(), []
    for c in codes:
        if c not in seen:
            seen.add(c)
            uniq.append(c)
    if len(uniq) != len(codes):
        print(f"  [提示] 「{sheet}」有 {len(codes) - len(uniq)} 个重复代码，已去重")
    return uniq


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("xlsx", type=Path)
    ap.add_argument("--at", required=True, help='数据时点，如 "2026-11-06 09:00"')
    ap.add_argument("--label", default="官方最后一次发布 · 仅公布报考比两端")
    ap.add_argument("--source", default="第三方整理（中公），官方报名系统「报考比」两端名单")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    if not a.xlsx.exists():
        raise SystemExit(f"找不到文件: {a.xlsx}")

    sheets = pick_sheets(a.xlsx)
    below = read_codes(a.xlsx, sheets["below5"])
    above = read_codes(a.xlsx, sheets["above200"])

    both = set(below) & set(above)
    if both:
        # 两端互斥，同一个代码两边都在只能是抓取错误。不猜，直接停。
        raise SystemExit(f"两端名单有 {len(both)} 个代码重复出现（应互斥），样例：{list(both)[:3]}")

    print(f"  低于 1:5   {len(below):5d} 个")
    print(f"  超过 1:200 {len(above):5d} 个")
    print(f"  合计两端   {len(below) + len(above):5d} 个")

    payload = {
        "at": a.at,
        "label": a.label,
        "source": a.source,
        "sourceFile": a.xlsx.name,
        "below5": below,
        "above200": above,
    }

    # 文件名带时点，方便和人数快照一起按时间排序
    stamp = a.at.replace("-", "").replace(":", "").replace(" ", "_")
    out = APPLY_DIR / f"{stamp}_bands.json"
    if a.dry_run:
        print(f"  [干跑] 将写入 {out}")
        return
    APPLY_DIR.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"  已写入 {out.relative_to(ROOT)} ({out.stat().st_size / 1024:.0f} KB)")
    print("  下一步：运行 tools/build_data.py 合并进岗位数据")


if __name__ == "__main__":
    main()
