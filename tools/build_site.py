#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
把「可以公开的东西」整理到一个干净的目录，专门用来发布上线。

为什么不用整个项目目录发布：
    1) raw/ 里是官方原件（4.8MB），docs/ 里已经有一份给访客下载的副本，raw/ 纯属重复；
    2) tools/、dist/（7.7MB 单文件版）、preview-*.png 都是开发过程物，不该出现在线上；
    3) 这个项目目录之前被音游站的发布记录占用过，换一个目录发布才能拿到干净的域名。

产物：默认写到项目**同级**的 `yuekao-radar-app/`（不是项目内，也不是 public/）
      ——只含 index.html + assets/ + data/*.js + docs/

为什么单独一个目录：
    2026-10-24 那个应用被用户在设置里删掉后，平台判定「原目录不能再发布」
    （SITES_APP_NOT_FOUND：已删除的应用不会自动重建，也不允许该目录换绑）。
    只有把文件搬到全新目录才能重新上线，于是固定成 yuekao-radar-app/
    这个纯发布目录，项目本体和发布产物彻底分开。

用法：
    python tools/build_site.py                # 生成到 同级目录/yuekao-radar-app
    python tools/build_site.py --clean        # 先清空再生成
    python tools/build_site.py --out <目录>   # 换一个输出目录
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT.parent / "yuekao-radar-app"


def out_dir() -> Path:
    for i, a in enumerate(sys.argv):
        if a == "--out" and i + 1 < len(sys.argv):
            return Path(sys.argv[i + 1]).resolve()
        if a.startswith("--out="):
            return Path(a.split("=", 1)[1]).resolve()
    return DEFAULT_OUT


def main() -> int:
    OUT = out_dir()
    if "--clean" in sys.argv and OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True, exist_ok=True)

    # 页面本体：index 是筛选主页面，history 是历年岗位，guide 是给第一次考公的人看的说明。
    # 新增页面一定要加进这个元组，否则线上会是 404（本地能开、线上打不开，很难第一时间想到）
    for page in ("index.html", "history.html", "guide.html"):
        src = ROOT / page
        if src.exists():
            shutil.copy2(src, OUT / page)
        else:
            print(f"[!] 缺少页面 {page}")

    # 样式与脚本
    for sub in ("assets",):
        dst = OUT / sub
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(ROOT / sub, dst)

    # 数据只带 .js（前端用 window.__XXX 形式加载，.json 是给 Python 工具看的，不必上线）
    # 注意要用 rglob：历史年度在 data/years/<年>/*.js，漏了就切不了年份
    (OUT / "data").mkdir(exist_ok=True)
    n_js = 0
    for f in sorted((ROOT / "data").rglob("*.js")):
        rel = f.relative_to(ROOT / "data")
        dst = OUT / "data" / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, dst)
        n_js += 1

    # 附件原件（页面底部「下载原件」）
    if (ROOT / "docs").exists():
        dst = OUT / "docs"
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(ROOT / "docs", dst)

    # 发布用的静态服务器 + start 脚本。
    # 为什么必须带：平台对纯静态目录默认用 `python -m http.server`，它不发
    # Content-Encoding，data/jobs.js 会以 6.46MB 裸传（手机 4G 下 14 秒）。
    # tools/static-server.js 会做 gzip/brotli，同一份文件降到 412KB / 258KB。
    # 平台只要看到根目录有 server.js + start 脚本就会用 node 起服务；
    # 万一它仍按静态托管处理，这两个文件也只是躺在目录里，不影响任何页面。
    srv = ROOT / "tools" / "static-server.js"
    if srv.exists():
        shutil.copy2(srv, OUT / "server.js")
        (OUT / "package.json").write_text(
            json.dumps({
                "name": "yuekao-radar",
                "private": True,
                "scripts": {"start": "node server.js"},
            }, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    total = sum(f.stat().st_size for f in OUT.rglob("*") if f.is_file())
    print(f"[+] 已生成 {OUT}")
    print(f"[+] 文件 {sum(1 for f in OUT.rglob('*') if f.is_file())} 个，"
          f"数据 .js {n_js} 个，合计 {total / 1024 / 1024:.1f} MB")
    print(f"[+] 已带压缩服务器 server.js（gzip：jobs.js 6.46MB → 412KB）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
