#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
把 index.html + assets/*.css + assets/*.js + data/*.js 打包成一个自包含的 HTML。

为什么要这个：
    手机上（微信/QQ 文件预览、各种 App 的「预览/代码」视图）打开 index.html 时，
    预览器只渲染 HTML 本体，不会去加载同目录的 assets/ 和 data/ 相对资源。
    结果就是样式全丢、岗位数据为空 —— 看起来像"手机版坏了"，其实是没带上文件。

产物：
    dist/粤考雷达-单文件版.html   （约 7.9MB，一个文件带走全部内容）

用法：
    python tools/build_single.py
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "index.html"
OUT_DIR = ROOT / "dist"
OUT_NAME = "粤考雷达-单文件版.html"

# 单文件版里没法带三个年度的分年数据（25MB），历年页只能指到线上
ONLINE_HISTORY = "https://yuekao-radar.app.workbuddy.host/history.html?sharecode=GFT7LSGMYP"
# 新手指南页同样是独立页面，单文件版里带不上，指向线上
ONLINE_GUIDE = "https://yuekao-radar.app.workbuddy.host/guide.html?sharecode=GFT7LSGMYP"

BANNER = (
    "<!-- 本文件由 tools/build_single.py 自动生成，请勿手改。\n"
    "     改动请改 index.html / assets/ / data/，然后重新运行 python tools/build_single.py -->\n"
)


def inline_css(html: str) -> tuple[str, int]:
    """<link rel=stylesheet href=...> -> <style>...</style>"""
    def repl(m: re.Match) -> str:
        href = m.group("href")
        path = ROOT / href.split("?")[0]  # 同上
        if not path.exists():
            raise SystemExit(f"[x] 找不到样式文件: {href}")
        css = path.read_text(encoding="utf-8")
        # CSS 里若有 </style 会被浏览器提前截断，这里没有，但保留防御
        css = css.replace("</style", "<\\/style")
        return f"<style>\n/* ==== {href} ==== */\n{css}\n</style>"

    pattern = re.compile(r'<link\s+rel="stylesheet"\s+href="(?P<href>[^"]+)"\s*/?>')
    html, n = pattern.subn(repl, html)
    return html, n


def inline_js(html: str) -> tuple[str, int]:
    """<script src="..."></script> -> <script>...</script>，保持原有顺序"""
    def repl(m: re.Match) -> str:
        src = m.group("src")
        path = ROOT / src.split("?")[0]   # 引用带 ?v= 版本号时按真实路径找文件
        if not path.exists():
            raise SystemExit(f"[x] 找不到脚本文件: {src}")
        js = path.read_text(encoding="utf-8")
        # 关键：JSON 数据里若出现 </script 字符串会提前闭合标签
        js = js.replace("</script", "<\\/script")
        return f'<script data-src="{src}">\n{js}\n</script>'

    pattern = re.compile(r'<script\s+src="(?P<src>[^"]+)"\s*>\s*</script>')
    html, n = pattern.subn(repl, html)
    return html, n


def relax_csp(html: str) -> tuple[str, int]:
    """单文件版把所有脚本、样式都内联了，必须放行 'unsafe-inline'。

    原始 index.html 的 CSP 是 `script-src 'self'`（线上版脚本都是外链文件），
    直接照搬到单文件版会把自己的内联脚本拦掉，页面变成空白。
    这里换成等价但仍然禁止外部资源的版本：不加载任何远程东西、不发任何请求。
    """
    inline_csp = (
        '<meta http-equiv="Content-Security-Policy" content="'
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
        "img-src 'self' data:; connect-src 'none'; base-uri 'none'; "
        "form-action 'none'; object-src 'none'\">"
    )
    pattern = re.compile(r'<meta http-equiv="Content-Security-Policy"[^>]*>')
    html, n = pattern.subn(inline_csp, html)
    return html, n


def add_noscript(html: str) -> str:
    """预览器若禁用 JS，至少给一句看得懂的提示，而不是满屏占位符"""
    tip = (
        '<noscript>\n'
        '<div style="margin:16px;padding:14px 16px;border-radius:10px;'
        'background:#fff4e5;border:1px solid #f0c48a;color:#7a4a00;'
        'font:14px/1.7 -apple-system,\'PingFang SC\',sans-serif">\n'
        '这个页面需要浏览器执行 JavaScript 才能筛岗位。你在用的预览器把脚本关掉了，'
        '请点右上角分享 → 用系统浏览器（Safari / Chrome / Edge / 夸克）打开本文件。\n'
        '</div>\n'
        '</noscript>\n'
    )
    return html.replace("<body>", "<body>\n" + tip, 1)


def main() -> int:
    if not SRC.exists():
        raise SystemExit(f"[x] 找不到 {SRC}")

    html = SRC.read_text(encoding="utf-8")

    # 1) 去掉原有的空行敏感：先在 <head> 后插入生成标记
    html = html.replace("<head>", "<head>\n" + BANNER, 1)

    # 2) 内联样式
    html, n_css = inline_css(html)

    # 3) 内联脚本（majors -> jobs -> filters -> policy -> app 的顺序由原文件决定）
    html, n_js = inline_js(html)

    # 3.5) 放宽 CSP 到允许内联，否则自己拦自己
    html, n_csp = relax_csp(html)

    # 3.6) 单文件版没有分年数据、也没有独立页面，两个入口都指到线上
    html = html.replace('href="history.html"', f'href="{ONLINE_HISTORY}"')
    html = html.replace('href="guide.html"', f'href="{ONLINE_GUIDE}"')

    # 4) 兜底提示
    html = add_noscript(html)

    # 5) 单文件版不再依赖外部资源，检查有没有漏网的相对引用。
    # 必须排除 data-src / data-href：内联后的标签会把原路径记在 data-src 上，
    # 不加这个后顾就会把自己内联成功的脚本误报成「外部引用」。
    # 剩下的 docs/* 是真外链（附件原件不在单文件版里），属已知限制。
    leftovers = re.findall(r'(?<!data-)(?:href|src)="(?!#|https?:|data:|mailto:|tel:)([^"]+)"', html)
    leftovers = [x for x in leftovers if not x.startswith("#")]

    OUT_DIR.mkdir(exist_ok=True)
    out = OUT_DIR / OUT_NAME
    out.write_text(html, encoding="utf-8")

    size_mb = out.stat().st_size / 1024 / 1024
    print(f"[+] 内联样式 {n_css} 个、脚本 {n_js} 个")
    if leftovers:
        print(f"[!] 仍有外部引用（不影响打开，但手机上看不到）：{leftovers}")
    print(f"[+] 输出：{out}")
    print(f"[+] 体积：{size_mb:.2f} MB")

    if n_css == 0 or n_js == 0:
        print("[!] 警告：没有匹配到外部资源，请检查 index.html 的引用格式")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
