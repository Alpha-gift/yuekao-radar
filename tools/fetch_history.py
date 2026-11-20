#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
抓取历年广东省考官方附件包（职位表 / 专业目录 / 咨询电话）。

为什么走这条路：
    目录页规律是 rsks.gd.gov.cn/wsbs/gwyks/<发布年>/<年度>gdsk/index.html，
    逐年点进「公告」正文页，附件是打包好的「附件 1-5.zip」。
    2021-2026 六个年度的目录页都还在线（已实测 200），附件也能下载。
    比二手站点整理的数据可靠得多——这是官方原件。

用法：
    python tools/fetch_history.py --years 2022 2023 2024 2025
    python tools/fetch_history.py --years 2021 --force

产物：raw/history/<年度>/附件N：广东省<年度>年….xls|doc
      （文件名保持官方原样，方便 build_data --year 直接认）
"""
from __future__ import annotations

import argparse
import io
import re
import sys
import zipfile
from pathlib import Path
from urllib.parse import urljoin
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent.parent
HIST = ROOT / "raw" / "history"
BASE = "https://rsks.gd.gov.cn"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")


def fetch(url: str, timeout: int = 60) -> bytes:
    req = Request(url, headers={"User-Agent": UA, "Referer": BASE + "/"})
    with urlopen(req, timeout=timeout) as r:
        return r.read()


def index_url(year: int) -> str:
    """年度目录页。2026 年度是 2025 年 10 月发的（提前批），所以发布年要减 1。"""
    publish = 2025 if year >= 2026 else year
    return f"{BASE}/wsbs/gwyks/{publish}/{year}gdsk/index.html"


def find_zip(year: int) -> str | None:
    """目录页 → 公告正文页 → 附件 zip 链接。"""
    try:
        idx = fetch(index_url(year)).decode("utf-8", "ignore")
    except Exception as e:
        print(f"  [x] 目录页打不开：{e}")
        return None

    posts = sorted(set(re.findall(rf'/wsbs/gwyks/\d+/{year}gdsk/content/post_\d+\.html', idx)))
    if not posts:
        print("  [x] 目录页里没有公告正文链接")
        return None

    for p in posts[:5]:
        try:
            html = fetch(BASE + p).decode("utf-8", "ignore")
        except Exception:
            continue
        if "考试录用公务员公告" not in html:
            continue
        m = re.search(r'https://rsks\.gd\.gov\.cn/attachment/[^"\']+\.zip', html)
        if m:
            print(f"  公告页 {p}")
            return m.group(0)
    print("  [x] 公告正文页里没找到附件 zip")
    return None


def unzip_to(data: bytes, dest: Path) -> int:
    """解压附件包。zip 里的文件名是 GBK 编码、没带 UTF-8 标志位，要手动转。"""
    dest.mkdir(parents=True, exist_ok=True)
    n = 0
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for info in z.infolist():
            raw = info.filename
            try:
                name = raw.encode("cp437").decode("gbk")
            except Exception:
                name = raw
            if name.endswith("/"):
                continue
            # 只留 .xls/.xlsx/.doc/.docx，跳过 macOS 的 __MACOSX 之类
            if "__MACOSX" in name or not re.search(r"\.(xls|xlsx|doc|docx)$", name, re.I):
                continue
            target = dest / Path(name).name
            target.write_bytes(z.read(info))
            print(f"    {target.name}  {len(target.read_bytes()) // 1024} KB")
            n += 1
    return n


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--years", nargs="+", type=int, required=True)
    ap.add_argument("--force", action="store_true", help="已存在也重新下载")
    args = ap.parse_args()

    total = 0
    for year in args.years:
        dest = HIST / str(year)
        if dest.exists() and any(dest.iterdir()) and not args.force:
            print(f"[=] {year} 年度已存在，跳过（{len(list(dest.iterdir()))} 个文件）")
            total += len(list(dest.iterdir()))
            continue

        print(f"[+] {year} 年度")
        zurl = find_zip(year)
        if not zurl:
            continue
        print(f"  附件包 {zurl}")
        try:
            data = fetch(zurl)
        except Exception as e:
            print(f"  [x] 下载失败：{e}")
            continue
        print(f"  {len(data) // 1024} KB")
        total += unzip_to(data, dest)
        # 留一份原始 zip，方便日后核对
        (dest / "attachments.zip").write_bytes(data)

    print(f"\n完成。raw/history 下共 {total} 个附件")
    return 0


if __name__ == "__main__":
    sys.exit(main())
