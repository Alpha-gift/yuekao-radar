"""最小的 HTTP 取数据工具，只用标准库。

为什么不用 requests：
    这两个脚本要在「自动化任务」里无人值守地跑，可能几年才动一次。
    依赖越少，越不容易因为环境变化而集体失效。标准库的 urllib 足够。

约定：
    http_get() 遇到 404 返回 None（探测「页面还没生成」是正常业务，不是异常），
    其他网络错误重试后抛异常，由调用方决定是「未知」还是「失败」。
"""

from __future__ import annotations

import gzip
import time
import urllib.error
import urllib.request

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)


def _decode(data: bytes) -> str:
    for enc in ("utf-8", "gb18030", "big5"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def http_get(url: str, timeout: int = 25, retries: int = 2, binary: bool = False):
    """GET 一个 URL。404 返回 None，其他错误重试后抛出。"""
    last: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": UA,
                    "Accept": "*/*",
                    "Accept-Encoding": "gzip",
                    "Accept-Language": "zh-CN,zh;q=0.9",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    data = gzip.decompress(data)
                return data if binary else _decode(data)
        except urllib.error.HTTPError as e:
            if e.code in (404, 410):
                return None
            last = e
        except Exception as e:  # 超时、DNS、连接重置
            last = e
        if attempt < retries:
            time.sleep(1.5 * (attempt + 1))
    raise last if last else RuntimeError(f"无法访问 {url}")
