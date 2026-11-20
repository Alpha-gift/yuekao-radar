"""监控广东省考公告是否发布，解析「报名时间」与「各职位报名人数」的发布时点。

为什么必须有这个脚本：
    整条报名数据链的起点是公告。公告没出，就不知道哪天报名，
    也就没法安排那 6 个时点的提醒和抓取。公告全年只发一次，
    而且没有任何「订阅」机制——只能定期来看一眼。这件事必须能无人值守地跑。

它只做三件事：
    1. 探测官方栏目有没有出现新一年度的考试项目
    2. 找到公告正文，用正则把日期解析成结构化字段
    3. 写成 data/watch/announcement-<年份>.json，供自动化任务读取

解析失败不会猜。拿不到就是拿不到，标 timePointsSource=heuristic 并写明原因——
考生按错日期等数据，比没有数据更糟。

用法：
    python tools/watch_announcement.py --year 2027
    python tools/watch_announcement.py --year 2027 --json
    python tools/watch_announcement.py --selftest tmp/gg2026.html
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urljoin

sys.path.insert(0, str(Path(__file__).resolve().parent))

from net import http_get

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
WATCH_DIR = ROOT / "data" / "watch"

BASE = "https://rsks.gd.gov.cn/wsbs/gwyks"

# 公告里出现这些词的不是我们要找的那一份
NOT_ANNOUNCEMENT = ("资格审核", "面试", "温馨提示", "笔试", "体检", "考察", "公示", "准考证", "补充")


# ----------------------------------------------------------------- 文本处理

def html_to_text(html: str) -> str:
    """去掉脚本样式和标签，把全角冒号统一成半角，方便写正则。"""
    html = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", html, flags=re.S | re.I)
    html = re.sub(r"<br\s*/?>|</p>|</div>|</tr>", "\n", html, flags=re.I)
    text = re.sub(r"<[^>]+>", "", html)
    text = text.replace("&nbsp;", " ").replace("&amp;", "&").replace("&#39;", "'")
    # 官方用「︰」(U+FE30) 表示时间分隔，肉眼是冒号但不是 ASCII
    text = text.replace("︰", ":").replace("：", ":").replace("﹕", ":")
    text = text.replace("－", "-").replace("～", "~")
    text = re.sub(r"[ \t\u3000]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def sentences(text: str) -> list[str]:
    return [s.strip() for s in re.split(r"[。\n]", text) if s.strip()]


# ----------------------------------------------------------------- 解析

REG_START = re.compile(
    r"(20\d{2})年\s*(\d{1,2})月\s*(\d{1,2})日\s*(\d{1,2})\s*:\s*(\d{2})\s*至\s*"
    r"(?:(\d{1,2})月)?\s*(\d{1,2})日\s*(\d{1,2})\s*:\s*(\d{2})"
)
COUNT_RELEASE = re.compile(r"(\d{1,2})月\s*(\d{1,2})日\s*至\s*(\d{1,2})日")
TIME_HM = re.compile(r"(\d{1,2})\s*:\s*(\d{2})")
# 官方措辞是「计划招考公务员11779名」，不是「招录」；两种都收，避免换年度改写法就失效
PLANNED = re.compile(r"计划招[考录][^。]{0,30}?(\d{3,6})\s*名|招[考录]公务员[^。]{0,20}?(\d{3,6})\s*名")


def parse_registration(text: str) -> dict | None:
    """解析「报名时间 2025年10月20日9:00至24日16:00」。

    注意：HTML 里「（一）报名时间」和日期常常是两行（<p> 分隔），
    所以标题行匹配不到时要连下一行一起试。
    """
    segs = sentences(text)
    for i, seg in enumerate(segs):
        if "报名时间" not in seg:
            continue
        for probe in (seg, seg + " " + (segs[i + 1] if i + 1 < len(segs) else "")):
            m = REG_START.search(probe)
            if m:
                break
        if not m:
            continue
        y, mo, d, h, mi, mo2, d2, h2, mi2 = m.groups()
        y, mo, d = int(y), int(mo), int(d)
        mo2 = int(mo2) if mo2 else mo
        d2, h2, mi2 = int(d2), int(h2), int(mi2)
        if mo2 < mo or (mo2 == mo and d2 < d):
            mo2 += 1  # 跨月
        start = datetime(y, mo, d, int(h), int(mi))
        end = datetime(y, mo2, d2, h2, mi2)
        return {"start": start.strftime("%Y-%m-%d %H:%M"),
                "end": end.strftime("%Y-%m-%d %H:%M"),
                "raw": probe.strip()[:120]}
    return None


def parse_time_points(text: str, fallback_year: int) -> tuple[list[str], str]:
    """解析「2025年10月20日至22日，每天12:00、18:00发布各职位完成报名的人数」。

    返回 (时点列表, 来源说明)。解析不出来时按近三年惯例推：报名首日起三天、每天 12:00 与 18:00。
    """
    for seg in sentences(text):
        if "完成报名的人数" not in seg and "各职位" not in seg:
            continue
        m = COUNT_RELEASE.search(seg)
        if not m:
            continue
        mo, d1, d2 = int(m.group(1)), int(m.group(2)), int(m.group(3))
        ym = re.search(r"(20\d{2})年", seg)
        year = int(ym.group(1)) if ym else fallback_year
        times = sorted({(int(h), int(mm)) for h, mm in TIME_HM.findall(seg)})
        if not times:
            continue
        points: list[str] = []
        for day in range(d1, d2 + 1):
            for h, mm in times:
                points.append(datetime(year, mo, day, h, mm).strftime("%Y-%m-%d %H:%M"))
        if points:
            return points, "announcement"
    return [], "unparsed"


def heuristic_points(reg: dict | None) -> list[str]:
    """公告里没写时点时的兜底：报名首日起第 1–3 天，每天 12:00 与 18:00（近三年惯例）。"""
    if not reg:
        return []
    start = datetime.strptime(reg["start"], "%Y-%m-%d %H:%M")
    out = []
    for delta in range(3):
        day = (start + timedelta(days=delta)).date()
        for h in (12, 18):
            out.append(datetime(day.year, day.month, day.day, h, 0).strftime("%Y-%m-%d %H:%M"))
    return out


def parse_announcement(html: str, fallback_year: int) -> dict:
    text = html_to_text(html)
    reg = parse_registration(text)
    points, source = parse_time_points(text, fallback_year)
    if not points:
        points = heuristic_points(reg)
        source = "heuristic" if points else "unknown"
    hire = PLANNED.search(text)
    return {
        "registration": reg,
        "timePoints": points,
        "timePointsSource": source,
        "plannedHires": int(hire.group(1) or hire.group(2)) if hire else None,
    }


# ----------------------------------------------------------------- 探测

def find_project_index(year: int) -> tuple[str | None, dict]:
    """找本年度的考试项目页。返回 (url, 探测记录)。

    官方路径规律：/wsbs/gwyks/<发布年份>/<项目代号>/index.html
    2026 年度省考发布于 2025 年，路径是 2025/2026gdsk。
    所以 2027 年度应是 <year-1>/<year>gdsk —— 但这是推测，所以两个都探。
    """
    release_year = year - 1
    probes: dict[str, str] = {}
    for url in (f"{BASE}/{release_year}/{year}gdsk/index.html",
                f"{BASE}/{release_year}/index.html"):
        try:
            html = http_get(url, timeout=25)
        except Exception as e:
            probes[url] = f"error: {e.__class__.__name__}"
            continue
        if not html:
            probes[url] = "404"
            continue
        probes[url] = f"ok {len(html)}B"
        if "gdsk/index.html" in url or f"{year}gdsk" in html:
            return url, probes
    return None, probes


def find_announcement_link(index_url: str, year: int) -> str | None:
    """在项目页里找「广东省XXXX年考试录用公务员公告」的链接。"""
    html = http_get(index_url, timeout=25)
    if not html:
        return None
    best = None
    for href, label in re.findall(r'<a[^>]+href=["\']([^"\']+)["\'][^>]*>(.*?)</a>', html, re.S):
        label = re.sub(r"<[^>]+>", "", label).strip()
        if "考试录用公务员" not in label or "公告" not in label:
            continue
        if any(bad in label for bad in NOT_ANNOUNCEMENT):
            continue
        exact = f"广东省{year}年考试录用公务员公告"
        score = 2 if label == exact else (1 if str(year) in label else 0)
        if score and (best is None or score > best[0]):
            best = (score, urljoin(index_url, href), label)
    return best[1] if best else None


def check(year: int) -> dict:
    now = datetime.now()
    result = {
        "targetYear": year,
        "checkedAt": now.strftime("%Y-%m-%d %H:%M:%S"),
        "status": "unknown",
        "probes": {},
    }

    index_url, probes = find_project_index(year)
    result["probes"] = probes
    if not index_url:
        result["status"] = "not_published"
        result["note"] = (f"官方尚未出现 {year} 年度省考的考试项目页"
                          f"（已探测 {len(probes)} 个地址）。公告通常 10 月发布。")
        return result

    result["projectIndex"] = index_url
    link = find_announcement_link(index_url, year)
    if not link:
        result["status"] = "not_published"
        result["note"] = f"项目页已出现（{index_url}），但还没有公告正文链接。可能正在上传，几小时后重试。"
        return result

    html = http_get(link, timeout=30)
    if not html:
        result["status"] = "unknown"
        result["note"] = f"项目页与公告链接都找到了，但正文抓取失败：{link}"
        return result

    parsed = parse_announcement(html, year)
    result.update({
        "status": "published",
        "announcementUrl": link,
        "announcementTitle": f"广东省{year}年考试录用公务员公告",
        **parsed,
    })
    if not parsed["registration"]:
        result["note"] = "公告已发布，但「报名时间」解析失败——请人工核对，不要按推定日期安排。"
    elif parsed["timePointsSource"] == "heuristic":
        result["note"] = "公告已发布，但「发布时点」未在正文中解析到，以下时点按近三年惯例推定，需人工核对。"
    else:
        result["note"] = "公告已发布，报名时间与发布时点均取自公告正文。"
    return result


# ----------------------------------------------------------------- 入口

def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int, default=date.today().year + 1)
    ap.add_argument("--json", action="store_true", help="只输出 JSON，便于自动化读取")
    ap.add_argument("--selftest", type=Path, help="用本地保存的公告 HTML 验证解析规则")
    args = ap.parse_args()

    if args.selftest:
        html = args.selftest.read_text(encoding="utf-8", errors="replace")
        parsed = parse_announcement(html, args.year)
        print(json.dumps(parsed, ensure_ascii=False, indent=1))
        return

    try:
        result = check(args.year)
    except Exception as e:
        result = {"targetYear": args.year, "status": "unknown",
                  "checkedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                  "note": f"网络异常，本次未完成检查：{e.__class__.__name__}: {e}"}

    WATCH_DIR.mkdir(parents=True, exist_ok=True)
    out = WATCH_DIR / f"announcement-{args.year}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return

    print(f"[{result['status']}] 目标年度 {args.year}　检查于 {result['checkedAt']}")
    if result.get("note"):
        print(result["note"])
    reg = result.get("registration")
    if reg:
        print(f"报名时间：{reg['start']} → {reg['end']}")
    for p in result.get("timePoints", []):
        print(f"  时点 {p}")
    if result.get("plannedHires"):
        print(f"计划招录：{result['plannedHires']} 名")
    print(f"已写入 {out.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
