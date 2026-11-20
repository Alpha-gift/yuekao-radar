"""把「各职位报名人数」统计表导入成标准快照，供 build_data.py 合并。

为什么单独一个脚本，而不是塞进 build_data.py：

    职位表（附件1）一年只发一次，是静态的；
    报名人数只有报名期间那 5 天里、按官方时点发布，是动态的，而且每年不止一份。

    两者生命周期完全不同。硬编码进主流程，会导致「没有报名数据就 build 失败」——
    而非报名期占了一年中的 360 天。所以做成可选输入：有快照就合并，没有就跳过。

用法：

    # 手工导入本地已经下载好的表
    python tools/import_apply.py raw/apply/xxx.xlsx \\
        --at "2025-10-22 18:00" \\
        --label "第 6 次全量发布（最后一次全量）" \\
        --source "第三方整理，口径为报名系统「成功报名人数」"

    # 只解析不落盘，用来确认列能不能认出来
    python tools/import_apply.py raw/apply/xxx.xlsx --at "2025-10-22 18:00" --dry-run

产出一份 data/apply/<时点>.json，build_data.py 会自动取时间最新的一份。

注意：本文件只负责「已经在我手里的表 → 标准快照」。
     自动去网上找表、下载、判断是哪个时点，是 tools/fetch_apply.py 的事。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import pandas as pd

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
APPLY_DIR = ROOT / "data" / "apply"

# 表头可能带换行和括号注释，例如：
#   成功报名人数(截止22日18点）
#   成功报名人数
COUNT_COL = re.compile(r"^成功报名人数|^报名人数")
CODE_COL = re.compile(r"^职位代码$")
HEAD_COL = re.compile(r"^录用人数$")


def find_table(path: Path) -> tuple[str, pd.DataFrame]:
    """在所有 sheet 里找到同时含「职位代码」「报名人数」的那张表。"""
    best = None
    for sheet in pd.ExcelFile(path).sheet_names:
        raw = pd.read_excel(path, sheet_name=sheet, header=None, nrows=12)
        for i in range(len(raw)):
            cells = [str(c).replace("\n", "").strip() for c in raw.iloc[i].tolist()]
            has_code = any(CODE_COL.match(c) for c in cells)
            has_count = any(COUNT_COL.match(c) for c in cells)
            if has_code and has_count:
                df = pd.read_excel(path, sheet_name=sheet, header=i).dropna(how="all")
                n = df.shape[0]
                if best is None or n > best[2]:
                    best = (sheet, df, n)
    if best is None:
        raise SystemExit(f"在 {path.name} 里找不到含「职位代码」+「报名人数」的工作表")
    return best[0], best[1]


def parse_table(path: Path) -> dict:
    """把表解析成 {职位代码: 报名人数}，不做落盘。"""
    sheet, df = find_table(path)
    clean = {c: str(c).replace("\n", "").strip() for c in df.columns}

    code_col = next((c for c, n in clean.items() if CODE_COL.match(n)), None)
    count_col = next((c for c, n in clean.items() if COUNT_COL.match(n)), None)
    head_col = next((c for c, n in clean.items() if HEAD_COL.match(n)), None)
    if not (code_col and count_col):
        raise SystemExit(f"列定位失败，现有列: {list(clean.values())}")

    items: dict[str, int] = {}
    dup = 0
    for _, r in df.iterrows():
        code = str(r[code_col]).strip()
        if not code or code.lower() == "nan":
            continue
        n = pd.to_numeric(r[count_col], errors="coerce")
        if pd.isna(n):
            continue
        n = int(n)
        if code in items:
            dup += 1
        items[code] = n

    # 官方「竞争比」应当等于 报名人数 / 录用人数；除不尽的属四舍五入展示，只统计不报错
    ragged = 0
    if head_col:
        for _, r in df.iterrows():
            code = str(r[code_col]).strip()
            hc = pd.to_numeric(r[head_col], errors="coerce")
            n = pd.to_numeric(r[count_col], errors="coerce")
            if pd.isna(hc) or pd.isna(n) or hc <= 0 or code not in items:
                continue
            if abs(round(n / hc) - n / hc) > 1e-6:
                ragged += 1

    return {
        "sheet": sheet,
        "rows": len(df),
        "items": items,
        "dup": dup,
        "ragged": ragged,
        "countHeader": clean[count_col],
        "headCol": bool(head_col),
    }


def import_table(xlsx: Path, at: str, label: str = "", source: str = "") -> dict:
    """解析并写入 data/apply/<时点>.json，返回 payload。"""
    if not xlsx.exists():
        raise SystemExit(f"文件不存在: {xlsx}")

    parsed = parse_table(xlsx)
    items = parsed["items"]
    total = sum(items.values())
    stamp = at.replace(":", "").replace(" ", "_").replace("-", "")

    APPLY_DIR.mkdir(parents=True, exist_ok=True)
    out = APPLY_DIR / f"{stamp}.json"
    payload = {
        "at": at,
        "label": label,
        "source": source,
        "sourceFile": xlsx.name,
        "sheet": parsed["sheet"],
        "count": len(items),
        "totalApplied": total,
        "items": items,
    }
    out.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    payload["_out"] = str(out)
    payload["_dup"] = parsed["dup"]
    payload["_ragged"] = parsed["ragged"]
    payload["_countHeader"] = parsed["countHeader"]
    return payload


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("xlsx", type=Path)
    ap.add_argument("--at", required=True, help='数据时点，如 "2025-10-22 18:00"')
    ap.add_argument("--label", default="", help="这次发布的说明")
    ap.add_argument("--source", default="", help="数据来源标注")
    ap.add_argument("--dry-run", action="store_true", help="只解析并打印，不写文件")
    args = ap.parse_args()

    if args.dry_run:
        parsed = parse_table(args.xlsx)
        total = sum(parsed["items"].values())
        print(f"工作表「{parsed['sheet']}」{parsed['rows']} 行")
        print(f"职位 {len(parsed['items'])} 个，去重前重复 {parsed['dup']} 行，报名合计 {total} 人")
        print(f"报名人数量列名：{parsed['countHeader']}")
        return

    payload = import_table(args.xlsx, args.at, args.label, args.source)
    print(f"使用工作表「{payload['sheet']}」")
    print(f"  职位数 {payload['count']}，重复代码 {payload['_dup']}，报名合计 {payload['totalApplied']} 人")
    print(f"  竞争比自洽性：{payload['_ragged']} 行除不尽（正常，官方多为四舍五入展示）")
    out = Path(payload["_out"])
    print(f"  已写入 {out.relative_to(ROOT)} ({out.stat().st_size/1024:.0f} KB)")
    print("  下一步：运行 tools/build_data.py 合并进岗位数据")


if __name__ == "__main__":
    main()
