#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
生成跨年度索引：哪些岗位是同一个岗位、它每年招多少人、报名多少人。

为什么单独生成一个轻量文件，而不是让前端把三年数据都加载进来：
    一年岗位表就 7-9MB，三年 25MB，手机上直接爆掉。
    这里只抽出「跨年对比要用到的十几个字段」，压缩到几百 KB，一次加载即可。

跨年怎么认「同一个岗位」——这是最容易出错的地方，所以规则写死在这：
    职位代码 14 位 = 单位代码(7) + 年度(2) + 系统码(2) + 序号(3)。
    抹掉年度段后，同一岗位跨年代码确实一致，但**序号每年会重排**
    （实测：抹年度段后 2025∩2026 有 6103 个"相同"，其中大部分岗位名已经变了）。
    所以代码只能用来定位单位，不能用来定位岗位。

    最终用「单位代码 + 职位名称」，并且**要求两边都唯一**才认：
    一个单位同一年可能有多个同名岗位（2026 年就有 1238 组），这时无法判断
    「今年这个」对应「去年哪个」，宁可标为无法对比，也不给错配对——
    错的报考信息会直接把考生带到竞争最激烈的岗位上。

用法：
    python tools/build_index.py
产物：
    data/years/cross.js / cross.json
"""
from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT_DIR = DATA / "years"

# 年度 -> 数据文件（最新一轮在 data/ 根目录，历史年度在 data/years/<年>/）
def jobs_path(year: int) -> Path:
    latest = DATA / "jobs.json"
    hist = OUT_DIR / str(year) / "jobs.json"
    return hist if hist.exists() else latest


def latest_year() -> int | None:
    """最新一轮的年度：读 data/meta.json（由 build_data.py 写入）。
    不要在这里写死年份——换年度时最容易忘的就是这种地方，忘了会静默少一个年度。"""
    try:
        meta = json.loads((DATA / "meta.json").read_text(encoding="utf-8"))
        return int(meta["year"])
    except Exception:
        return None


def load_jobs(year: int) -> list[dict]:
    p = jobs_path(year)
    if not p.exists():
        return []
    d = json.loads(p.read_text(encoding="utf-8"))
    return d["jobs"] if isinstance(d, dict) else d


def fingerprint(job: dict) -> str:
    """单位代码 + 职位名称。单位代码是职位代码前 7 位，跨年稳定。"""
    return job["id"][:7] + "|" + job["title"]


def slim(job: dict, year: int) -> dict:
    """跨年对比真正用得上的字段，别把整条岗位塞进来。"""
    return {
        "id": job["id"],
        "hc": job["headcount"],                        # 招录人数
        "edu": job["education"],
        "deg": job["degree"],
        "majorN": sum(len(v or []) for v in job["majors"].values()),  # 专业要求条数（越少越宽）
        "unlimited": 1 if job["majorUnlimited"] else 0,
        "exp2y": 1 if job["exp2y"] else 0,
        "fresh": job.get("freshGrad") or "",
        "party": 1 if job["requirements"]["party"] else 0,
        "psy": 1 if job["psychTest"] else 0,
        "region": job["region"],
        "system": job["system"],
        "applied": job["applied"],                     # 只有最新一轮有，其余为 null
        # 门槛宽松度评分：没有报名数据的年份，用它来近似「热门程度」
        "loose": loose_score(job),
    }


def loose_score(job: dict) -> int:
    """报考门槛宽松度 0-100，越高代表能报的人越多、越容易成为热门。

    这不是真实的报名热度，只是用招录条件反推的代理指标——
    不限专业、不限基层经历、学历门槛低、没有党员/法考等附加条件，通常报的人就多。
    页面上必须标明是「推测」，不能让人当成真实报名数。
    """
    s = 0
    s += 25 if job["majorUnlimited"] else 0
    s += 15 if not job["exp2y"] else 0
    edu = job["education"]
    if "大专" in edu:
        s += 20
    elif "本科" in edu:
        s += 12
    s += 10 if not job["requirements"]["party"] else 0
    s += 10 if not job["psychTest"] else 0
    s += 10 if not job["requirements"]["lawCert"] else 0
    s += 10 if job["headcount"] >= 3 else 0
    return min(s, 100)


def main() -> int:
    years = {int(p.name) for p in OUT_DIR.iterdir() if p.is_dir() and p.name.isdigit()}
    ly = latest_year()
    if ly:
        years.add(ly)
    years = sorted(years)
    data = {y: load_jobs(y) for y in years}
    data = {y: d for y, d in data.items() if d}
    years = sorted(data)

    # 每年的指纹频次：用来判断"这一年里这个岗位是否唯一"
    freq = {y: Counter(fingerprint(j) for j in data[y]) for y in years}
    uniq = {y: {k for k, v in freq[y].items() if v == 1} for y in years}

    chains: dict[str, dict] = {}
    ambiguous_keys: set[str] = set()

    for y in years:
        for job in data[y]:
            k = fingerprint(job)
            if k not in uniq[y]:
                # 这一年里同名岗位有多个，无法确定对上哪一个 → 这一年不参与对比
                ambiguous_keys.add(k)
                continue
            chains.setdefault(k, {})[str(y)] = slim(job, y)

    # 至少两个年度都在的才算「可比」
    chains = {k: v for k, v in chains.items() if len(v) >= 2}

    # 单位代码 -> 单位名称。
    # 为什么必须单独带一份：跨年对比的卡片标题得直接写单位名，
    # 只给「单位代码 1990009」没人愿意去查——考生不知道那是省委统战部。
    # 取最新年度的叫法：有 247 个代码在不同年度名称不同（机构改名，
    # 如「广东省政务服务数据管理局」→「广东省政务服务和数据管理局」），
    # 用最新的最接近现在的说法。
    unit_name: dict[str, str] = {}
    for y in years:                      # years 是升序，后写入的年度覆盖前面的
        for job in data[y]:
            unit_name[job["id"][:7]] = job["unit"]
    # 只保留真正出现在链条里的单位，避免把 6500 个无关单位塞进文件
    used = {k.split("|")[0] for k in chains}
    unit_name = {c: n for c, n in unit_name.items() if c in used}

    meta = {}
    for y in years:
        # 报名快照的时点：从那一年的 filters.json 里取（build_data 写进去的）。
        # 历年页要在标题上写「截至 X」，不能拿最新一年的时点冒充所有年份。
        at = ""
        try:
            fp = (OUT_DIR / str(y) / "filters.json") if y != ly else (DATA / "filters.json")
            at = (json.loads(fp.read_text(encoding="utf-8")).get("apply") or {}).get("at") or ""
        except Exception:
            at = ""
        meta[str(y)] = {
            "jobs": len(data[y]),
            "hc": sum(j["headcount"] for j in data[y]),
            "hasApply": any(j["applied"] is not None for j in data[y][:500]),
            "applyAt": at,
        }

    payload = {
        "years": years,
        "meta": meta,
        "chains": chains,
        "units": unit_name,
        "ambiguous": len(ambiguous_keys),
        "note": ("跨年对比只收录「单位代码 + 职位名称都唯一」的岗位；"
                 "同一单位有多个同名岗位时无法确定对应关系，标为不可比。"),
    }

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    (OUT_DIR / "cross.json").write_text(text, encoding="utf-8")
    (OUT_DIR / "cross.js").write_text(f"window.__YK_CROSS={text};", encoding="utf-8")
    # 年度清单：前端先读它决定显示哪几个年份
    years_text = json.dumps({"years": years, "meta": meta}, ensure_ascii=False, separators=(",", ":"))
    (OUT_DIR / "index.js").write_text(f"window.__YK_YEARS={years_text};", encoding="utf-8")

    print(f"[+] 年度 {years}")
    for y in years:
        m = meta[str(y)]
        print(f"    {y}: {m['jobs']} 岗 / {m['hc']} 人 / 报名数据 {'有' if m['hasApply'] else '无'}")
    pairs = sum(1 for v in chains.values() if len(v) >= 2)
    full = sum(1 for v in chains.values() if len(v) >= len(years))
    print(f"[+] 可跨年对比的岗位 {pairs} 个（其中 {len(years)} 个年度都在 {full} 个）")
    print(f"[+] 因同名无法确定对应关系的 {len(ambiguous_keys)} 组（已排除，不猜）")
    print(f"[+] cross.js {len(text.encode()) / 1024:.0f} KB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
