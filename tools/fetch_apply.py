"""在官方公布「各职位报名人数」的时点，自动找表、下载、导入、算增量。

它和 import_apply.py 的分工：
    import_apply.py  我手里已经有一份表 → 变成标准快照
    fetch_apply.py   我手上什么都没有 → 自己去网上找表、判断是不是这次的、再调 import_apply

为什么这件事必须做成脚本：
    官方一轮只发 6 次全量，每次间隔 6 小时，而且**过期不补**。
    第三方整理的明细表通常只保留最近一两期。错过就永久缺失，
    所以到点必须自动去取，不能靠人想起来。

最重要的一段逻辑是「怎么确认表没拿错」：
    1. 表头若写明「截止22日18点」，就以它为准，和期望时点比对；
    2. 表头没写（很常见），就和上一份快照逐岗比对——
       9344 个岗位两次数字完全一致的概率约等于零，一致即说明表没更新；
    3. 拿不准就不导入，报出来等人判断。宁可空一次，不可错一次。

用法：
    python tools/fetch_apply.py --at "2026-10-20 12:00"
    python tools/fetch_apply.py --at "2026-10-20 12:00" --url https://.../xxx.xlsx
    python tools/fetch_apply.py --at "2026-10-20 12:00" --rebuild     # 顺带重建页面数据
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urljoin

sys.path.insert(0, str(Path(__file__).resolve().parent))

from import_apply import import_table, parse_table  # noqa: E402
from net import http_get  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
APPLY_JSON = ROOT / "data" / "apply"
RAW_APPLY = ROOT / "raw" / "apply"
WATCH = ROOT / "data" / "watch"

# 数据源：官方明细在登录后的系统里，没有公开接口；这里是第三方整理件。
# 换年度若这些地址失效，把新的页面地址加进来即可，脚本逻辑不用改。
SOURCES = [
    "https://gd.huatu.com/zt/gdskbmrs/",
]

XLSX_LINK = re.compile(r'https?://[^\s"\'<>]+?\.(?:xlsx|xls)(?:\?[^\s"\'<>]*)?', re.I)
PATH_DATE = re.compile(r"/uploads/soft/(\d{2})(\d{2})(\d{2})/")
# 表头里的时点标注，例如「成功报名人数(截止22日18点)」
HEADER_CUTOFF = re.compile(r"截止\s*(\d{1,2})\s*日\s*(\d{1,2})\s*[点时]")
# 官方的「极端值」表（只含 >1:200 与 <1:5 的岗位），不能当全量用
EXTREME_HINT = re.compile(r"极端|过高|过低")


def log(msg: str) -> None:
    print(msg, flush=True)


def discover(at: datetime) -> tuple[str | None, list[str]]:
    """从数据源页面里找候选表。返回 (最佳链接, 说明列表)。"""
    notes: list[str] = []
    cands: list[tuple[datetime, str, str]] = []
    for page in SOURCES:
        try:
            html = http_get(page, timeout=30)
        except Exception as e:
            notes.append(f"{page} 打不开（{e.__class__.__name__}）")
            continue
        if not html:
            notes.append(f"{page} 返回空")
            continue
        links = {urljoin(page, u) for u in XLSX_LINK.findall(html)}
        for url in links:
            m = PATH_DATE.search(url)
            if not m:
                notes.append(f"无法判断日期，跳过：{url}")
                continue
            y, mo, d = 2000 + int(m.group(1)), int(m.group(2)), int(m.group(3))
            try:
                stamp = datetime(y, mo, d)
            except ValueError:
                continue
            # 只认报名期附近的表，避免抓到上一年度残留
            if at - timedelta(days=10) <= stamp <= at + timedelta(days=2):
                cands.append((stamp, url, page))
        notes.append(f"{page}：找到 {len(links)} 个表格链接，其中 {sum(1 for c in cands if c[2]==page)} 个在时间窗内")
    if not cands:
        return None, notes
    cands.sort(key=lambda c: c[0], reverse=True)
    return cands[0][1], notes


def cutoff_from_header(count_header: str, at: datetime) -> datetime | None:
    """表头写明「截止22日18点」时，解析成时间点；没写返回 None。"""
    m = HEADER_CUTOFF.search(count_header or "")
    if not m:
        return None
    day, hour = int(m.group(1)), int(m.group(2))
    try:
        return datetime(at.year, at.month, day, hour, 0)
    except ValueError:
        return None


def previous_snapshot(at: datetime) -> dict | None:
    """取时点早于本次的最新一份快照，用来算增量。"""
    best = None
    for f in sorted(APPLY_JSON.glob("*.json")):
        try:
            snap = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        try:
            t = datetime.strptime(snap["at"], "%Y-%m-%d %H:%M")
        except Exception:
            continue
        if t < at and (best is None or t > best[0]):
            best = (t, snap)
    return best[1] if best else None


def match_existing(items: dict) -> dict | None:
    """在已存快照里找内容完全一致的一份。

    这是防「拿错期次」的主力：第三方页面只保留最近一两期，
    到点时若它还没更新，下载到的其实是上一期。9344 个岗位逐个数字都相同的概率
    约等于零，所以命中即说明「页面还没换」。
    """
    for f in sorted(APPLY_JSON.glob("*.json")):
        try:
            snap = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if snap.get("items") == items:
            return snap
    return None


def job_ids() -> set[str]:
    p = ROOT / "data" / "jobs.json"
    if not p.exists():
        return set()
    try:
        return {j["id"] for j in json.loads(p.read_text(encoding="utf-8"))}
    except Exception:
        return set()


def write_trend() -> list[dict]:
    rows = []
    for f in sorted(APPLY_JSON.glob("*.json")):
        try:
            s = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        items = s.get("items", {})
        rows.append({
            "at": s.get("at", f.stem),
            "label": s.get("label", ""),
            "count": s.get("count", len(items)),
            "totalApplied": s.get("totalApplied", sum(items.values())),
            "zero": sum(1 for v in items.values() if v == 0),
            "sourceFile": s.get("sourceFile", ""),
        })
    rows.sort(key=lambda r: r["at"])
    WATCH.mkdir(parents=True, exist_ok=True)
    (WATCH / "trend.json").write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--at", required=True, help='本次时点，如 "2026-10-20 12:00"')
    ap.add_argument("--url", help="直接给表格链接，跳过自动发现")
    ap.add_argument("--force", action="store_true", help="即使判定为未更新也导入")
    ap.add_argument("--rebuild", action="store_true", help="导入后运行 build_data.py")
    args = ap.parse_args()

    at = datetime.strptime(args.at, "%Y-%m-%d %H:%M")
    stamp_name = at.strftime("%Y-%m-%d-%H%M")

    log(f"时点 {at.strftime('%Y-%m-%d %H:%M')}")

    # ---------- 1. 找表
    url = args.url
    if not url:
        url, notes = discover(at)
        for n in notes:
            log(f"  [源] {n}")
    if not url:
        log("")
        log("结论：没有找到可下载的表格。")
        log("可能原因：官方还没发布，或第三方页面尚未更新（通常发布后 10–40 分钟）。")
        log("手工兜底：把表格下载到 raw/apply/ 后运行")
        log(f'  python tools/import_apply.py raw/apply/xxx.xlsx --at "{args.at}"')
        raise SystemExit(2)

    log(f"  选中表：{url}")

    # ---------- 2. 下载
    RAW_APPLY.mkdir(parents=True, exist_ok=True)
    raw = RAW_APPLY / f"apply-{stamp_name}.xlsx"
    if not raw.exists():
        data = http_get(url, timeout=120, binary=True)
        if not data:
            log("  下载失败：返回空")
            raise SystemExit(2)
        raw.write_bytes(data)
        log(f"  已保存 {raw.relative_to(ROOT)} ({len(data)/1024/1024:.1f} MB)")
    else:
        log(f"  本地已有 {raw.relative_to(ROOT)}，跳过下载")

    # ---------- 3. 校验：这份表到底是不是这个时点的
    parsed = parse_table(raw)
    cutoff = cutoff_from_header(parsed["countHeader"], at)
    if cutoff:
        log(f"  表头标注时点：{cutoff.strftime('%Y-%m-%d %H:%M')}")
        if cutoff != at and not args.force:
            log(f"  中止：表头标注的是 {cutoff:%m-%d %H:%M}，不是本次 {at:%m-%d %H:%M}。")
            log("  说明第三方还没换成新一期。稍后重跑，或加 --force 强行导入。")
            raise SystemExit(3)

    same = match_existing(parsed["items"])
    if same and not args.force:
        log(f"  中止：内容与已存的「{same['at']}」那份逐岗完全一致，判定页面还没换新一期。")
        log("  稍后重跑，或加 --force 强行导入。")
        raise SystemExit(3)

    prev = previous_snapshot(at)

    # ---------- 4. 导入
    payload = import_table(
        raw,
        args.at,
        label=f"第 {at.hour} 点发布" if not cutoff else f"官方发布（表头标注 {cutoff:%m-%d %H:%M}）",
        source=f"自动抓取自 {url}",
    )
    total = payload["totalApplied"]
    log(f"  职位 {payload['count']} 个，报名合计 {total} 人")

    # ---------- 5. 增量与结构
    if prev:
        d = total - prev.get("totalApplied", 0)
        log(f"  较上次 {prev['at']}：{d:+d} 人")
        old = prev.get("items", {})
        grow = sorted(((payload["items"].get(k, 0) - old.get(k, 0), k) for k in payload["items"]),
                      reverse=True)[:3]
        for delta, code in grow:
            if delta > 0:
                log(f"    新增最多 {code}：{old.get(code, 0)} → {payload['items'][code]}（{delta:+d}）")
    zero = sum(1 for v in payload["items"].values() if v == 0)
    log(f"  无人报名岗位：{zero} 个")

    # ---------- 6. 与岗位表对不对得上
    ids = job_ids()
    if ids:
        hit = len(ids & set(payload["items"]))
        cov = 100 * hit / len(ids)
        log(f"  与 data/jobs.json 匹配：{hit}/{len(ids)}（{cov:.1f}%）")
        if cov < 99:
            log("  [警告] 覆盖率过低，说明快照的年度与当前岗位表不一致。")
            log("         数据已存档到 data/apply/，但不要合并进页面。")

    rows = write_trend()
    log(f"  趋势文件已更新：data/watch/trend.json（共 {len(rows)} 个时点）")

    if args.rebuild:
        if ids and 100 * len(ids & set(payload["items"])) / len(ids) < 99:
            log("  覆盖率不足，跳过 rebuild。")
        else:
            import subprocess
            log("  重建页面数据…")
            subprocess.run([sys.executable, str(ROOT / "tools" / "build_data.py")], check=False)


if __name__ == "__main__":
    main()
