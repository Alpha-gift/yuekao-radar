"""
粤考雷达 · 数据构建脚本
=========================
把 5 个官方附件（.xls）清洗成前端可直接读取的结构化数据，并按筛选需求重新归类。

用法：
    python tools/build_data.py

输入：raw/*.xls
输出：data/jobs.json / jobs.js          9344 个岗位，统一 schema
      data/majors.json / majors.js      专业三级树 + 代码对照
      data/filters.json / filters.js    筛选项与计数（预计算，前端不用自己数）
      data/meta.json                    统计、枚举换算表、校验日志

设计原则：
  1. 原始文件只读，绝不修改；
  2. 每一步都留计数器和断言，错了立刻停，不产出半成品；
  3. 换年度只需改下面的文件名，代码逻辑不动。
"""

from __future__ import annotations

import json
import re
import shutil
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.stdout.reconfigure(encoding="utf-8")

# ---------------------------------------------------------------- 路径与配置

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "raw"
DATA_DIR = ROOT / "data"

# ---------------------------------------------------------------- 换年度
# 年份不再写死。附件命名规则：附件N：广东省<年份>年考试录用公务员<内容>.xls
# 换年度只有两步：把新附件丢进 raw/，然后 `python tools/build_data.py --year 2027`。
# 不带 --year 时自动取 raw/ 里最新的年份；旧年份的附件留着不删也不会被读。

BASELINE_YEAR = 2026

ATTACH_KINDS = {
    "JOB_FILE":   ("附件1", "职位表"),
    "MAJOR_FILE": ("附件3", "专业参考"),
    "PHONE_FILE": ("附件5", "咨询"),
}


def _cli_year() -> int | None:
    """支持 --year 2027 / --year=2027 两种写法。"""
    for i, a in enumerate(sys.argv):
        if a == "--year" and i + 1 < len(sys.argv):
            return int(sys.argv[i + 1])
        if a.startswith("--year="):
            return int(a.split("=", 1)[1])
    return None


def _latest_year() -> int:
    """raw/ 与 raw/history/ 里出现过的最大年度。"""
    ys: set[int] = set()
    dirs = [RAW_DIR]
    hist = RAW_DIR / "history"
    if hist.is_dir():
        dirs += [d for d in hist.iterdir() if d.is_dir()]
    for d in dirs:
        for f in d.glob("*.xls*"):
            m = re.search(r"(20\d{2})\s*年", f.name.replace(" ", ""))
            if m:
                ys.add(int(m.group(1)))
    return max(ys) if ys else BASELINE_YEAR


def raw_dir_for(year: int) -> Path:
    """某年度的原始附件放在哪。历史年度统一放 raw/history/<年度>/；
    当年（最新一轮）仍在 raw/ 根目录，保持原有流程不变。"""
    hist = RAW_DIR / "history" / str(year)
    if hist.is_dir() and any(hist.glob("*.xls*")):
        return hist
    return RAW_DIR


def _scan_raw(where: Path | None = None) -> dict[str, dict[int, Path]]:
    """把 raw/ 里的官方附件按 种类 -> {年份: 路径} 归类。

    只认「附件N」前缀 + 关键词，不依赖完整文件名——官方每年会改标题措辞
    （「报考咨询电话」/「咨询电话」之类），钉死全名明年就找不到文件。
    """
    where = where or RAW_DIR
    found: dict[str, dict[int, Path]] = {k: {} for k in ATTACH_KINDS}
    for p in sorted(where.iterdir()):
        if p.suffix.lower() not in (".xls", ".xlsx"):
            continue
        flat = p.name.replace(" ", "").replace("　", "")
        for kind, (prefix, keyword) in ATTACH_KINDS.items():
            if not flat.startswith(prefix) or keyword not in flat:
                continue
            m = re.search(r"(20\d{2})\s*年", flat)
            if m:
                found[kind][int(m.group(1))] = p
    return found


def _resolve_files() -> tuple[int, dict[str, Path]]:
    # 先确定年份，再按年度选目录（历史年度在 raw/history/<年>/）
    _years: set[int] = set()
    for d in [RAW_DIR, *sorted((RAW_DIR / "history").glob("*"))] if (RAW_DIR / "history").is_dir() else [RAW_DIR]:
        if not d.is_dir():
            continue
        for p in d.glob("*.xls*"):
            m = re.search(r"(20\d{2})\s*年", p.name.replace(" ", ""))
            if m:
                _years.add(int(m.group(1)))
    _want = _cli_year() or (max(_years) if _years else BASELINE_YEAR)
    scanned = _scan_raw(raw_dir_for(_want))
    year = _want

    picked: dict[str, Path] = {}
    missing: list[str] = []
    for kind in ATTACH_KINDS:
        path = scanned[kind].get(year)
        if path is None:
            missing.append(kind)
        else:
            picked[kind] = path

    if missing:
        have = sorted(p.name for p in raw_dir_for(_want).glob("*.xls*"))
        need = "、".join(ATTACH_KINDS[k][0] for k in missing)
        raise SystemExit(
            f"[x] raw/ 里找不到 {year} 年的附件：{need}\n"
            f"    raw/ 现有：\n      " + ("\n      ".join(have) if have else "(空)") +
            f"\n    命名需形如「附件1：广东省{year}年考试录用公务员职位表.xls」"
        )
    return year, picked


DATA_YEAR, _FILES = _resolve_files()
JOB_FILE = _FILES["JOB_FILE"]
MAJOR_FILE = _FILES["MAJOR_FILE"]
PHONE_FILE = _FILES["PHONE_FILE"]

# 报名人数快照目录：文件名即时间戳（20251022_1800.json），取最新一份合并。
# 目录为空也允许——非报名期本来就没有数据，不能因此让整个构建失败。
APPLY_DIR = DATA_DIR / "apply"

# 6 张表的表头行位置各不相同，这是第一个坑。2026 那一轮的实测值记在这里当基线，
# 但正式使用时会自动探测（见 _detect_sheets）——官方每年可能增减说明行，
# 写死行号会「读到上一行标题当列名」然后静默产出错数据。
SHEETS_BASELINE = {
    "县以上机关": 2,
    "公安": 1,
    "法院": 1,
    "检察院": 1,
    "监狱戒毒": 1,
    "乡镇机关": 2,
}


def _detect_sheets(path: Path) -> tuple[dict[str, str], dict[str, int], list[str]]:
    """探测真实工作表名和表头行号，返回 (系统->sheet名, 系统->表头行, 差异说明)。

    表头行 = 前 10 行里第一行含「职位代码」的行。找不到才退回基线值。
    系统名（县以上机关/公安/…）是下游 SYSTEM_GROUP 的键，必须保持基线写法，
    官方改了 sheet 名也不跟着变，否则归类会整批失配。
    """
    xl = pd.ExcelFile(path)
    names = xl.sheet_names
    sheet_of: dict[str, str] = {}
    header_of: dict[str, int] = {}
    notes: list[str] = []

    for system, fallback_row in SHEETS_BASELINE.items():
        if system in names:
            real = system
        else:
            real = next((n for n in names if system in n or n in system), None)
            if real is None:
                raise SystemExit(
                    f"[x] 职位表里找不到「{system}」工作表\n    实际有：{names}")
            notes.append(f"sheet 名变化：「{system}」→「{real}」")

        probe = pd.read_excel(path, sheet_name=real, header=None, nrows=10)
        row = fallback_row
        for i in range(len(probe)):
            cells = [str(x).replace("\n", "").strip() for x in probe.iloc[i].tolist()]
            if any("职位代码" in c for c in cells):
                row = i
                break
        if row != fallback_row:
            notes.append(f"表头行变化：「{system}」{fallback_row} → {row}")
        header_of[system] = row
        sheet_of[system] = real

    extra = [n for n in names if n not in sheet_of.values()]
    if extra:
        notes.append(f"出现未使用的工作表：{extra}（若官方新增了系统类别，需要补 SYSTEM_GROUP）")
    return sheet_of, header_of, notes


SHEET_OF, SHEETS, SHEET_NOTES = _detect_sheets(JOB_FILE)

_SHEET_CACHE: dict[str, list[str]] = {}


def pick_sheet(path: Path, want: str) -> str:
    """按名字取工作表；官方改了名就退回关键词匹配，实在找不到再报错并列出全部。

    专业目录和咨询电话这两张表的 sheet 名里带括号说明，官方调整措辞的频率
    比职位表高，硬取会直接 KeyError，用这个函数兜一层。
    """
    key = str(path)
    if key not in _SHEET_CACHE:
        _SHEET_CACHE[key] = pd.ExcelFile(path).sheet_names
    names = _SHEET_CACHE[key]
    if want in names:
        return want
    core = re.sub(r"[（(].*?[）)]", "", want)
    hits = [n for n in names if core in n or n in core]
    if len(hits) == 1:
        log(f"  [sheet] 「{want}」→「{hits[0]}」")
        return hits[0]
    raise SystemExit(
        f"[x] {path.name} 里找不到工作表「{want}」\n    实际有：{names}")

# ---------------------------------------------------------------- 重新归类
# 「重新归类」指把官方给的一堆原始字段，整理成考生真正会用来筛岗位的维度。

# 维度一：系统归并。官方分 6 张表，考生脑子里其实只有 3 类
SYSTEM_GROUP = {
    "县以上机关": "党政机关",
    "乡镇机关": "乡镇街道",
    "公安": "公检法司",
    "法院": "公检法司",
    "检察院": "公检法司",
    "监狱戒毒": "公检法司",
}

# 维度二：区域归并。官方只给到地级市，考生更常按「珠三角 / 粤东西北」考虑
REGION_GROUP = {
    "珠三角": ["广州", "深圳", "珠海", "佛山", "惠州", "东莞", "中山", "江门", "肇庆"],
    "粤东": ["汕头", "汕尾", "潮州", "揭阳"],
    "粤西": ["阳江", "湛江", "茂名"],
    "粤北": ["韶关", "河源", "梅州", "清远", "云浮"],
}
REGION_TO_GROUP = {city: g for g, cities in REGION_GROUP.items() for city in cities}

# 维度三：学历 / 学位换算表（等级用于「本科以上是否包含我」这类判断）
EDU_LEVEL = {"大专": 1, "本科": 2, "研究生": 3}
DEGREE_LEVEL = {"学士": 1, "硕士": 2, "博士": 3}

EDU_MAP = {
    "大专": ([1], False),
    "大专以上": ([1], True),
    "大专、本科": ([1, 2], False),
    "本科": ([2], False),
    "本科以上": ([2], True),
    "研究生": ([3], False),
    "研究生以上": ([3], True),
}

DEGREE_MAP = {
    "学士": ([1], False),
    "学士以上": ([1], True),
    "学士、硕士": ([1, 2], False),
    "硕士": ([2], False),
    "硕士以上": ([2], True),
    "博士": ([3], False),
    "博士以上": ([3], True),
    "不限": ([], False),
}

# 广东省 21 个地级市，用来校验考区字段没有脏数据
GD_CITIES = {
    "广州", "深圳", "珠海", "汕头", "佛山", "韶关", "河源", "梅州", "惠州", "汕尾",
    "东莞", "中山", "江门", "阳江", "湛江", "茂名", "肇庆", "清远", "潮州", "揭阳", "云浮",
}

# 专业列（三个学历层次）
MAJOR_COLS = {
    "postgraduate": "研究生专业名称及代码",
    "undergraduate": "本科专业名称及代码",
    "college": "大专专业名称及代码",
}

# 每个岗位最终都会有的列；表里缺的列在后面统一补齐
CANON_COLS = [
    "招考单位", "单位代码", "招考职位", "职位代码", "职位简介", "职位类型",
    "录用人数", "学历", "学位",
    "研究生专业名称及代码", "本科专业名称及代码", "大专专业名称及代码",
    "是否要求2年以上基层工作经历", "是否限应届毕业生报考",
    "是否开展心理素质测评", "其他要求", "考区",
]

MISSING_DEFAULTS = {
    "职位类型": ("未标注", True),
    "是否要求2年以上基层工作经历": ("否", True),
    "是否开展心理素质测评": ("否", True),
}

report: list[str] = []
INFERRED: dict[str, list[str]] = {}   # 哪张表缺了哪些列、按口径补了什么，必须留痕


def log(msg: str) -> None:
    print(msg)
    report.append(msg)


# ------------------------------------------------- 阶段 1：读取并对齐 6 张表

def load_jobs() -> pd.DataFrame:
    frames = []
    for system, header_row in SHEETS.items():
        df = pd.read_excel(JOB_FILE, sheet_name=SHEET_OF[system], header=header_row)
        # 列名里的换行符是排版用的，统一去掉
        df.columns = [str(c).replace("\n", "").strip() for c in df.columns]
        df = df.dropna(how="all")
        # 只保留有职位代码的行（过滤标题行、说明行、页脚）
        df = df[df["职位代码"].notna()].copy()
        df["系统类别"] = system
        frames.append(df)
        log(f"  读取「{system}」: {len(df)} 行, {len(df.columns)} 列")

        missing = [c for c in CANON_COLS if c not in df.columns]
        if missing:
            INFERRED[system] = missing
            log(f"    [缺列] {missing}")

    raw = pd.concat(frames, ignore_index=True, sort=False)

    for col in CANON_COLS:
        if col not in raw.columns:
            default, _ = MISSING_DEFAULTS[col]
            raw[col] = np.where(raw.index >= 0, default, default)
            log(f"  [补列] 「{col}」全表缺失 -> 填「{default}」")
        elif col in MISSING_DEFAULTS:
            # 值为空时也填默认值，避免后续 astype(str) 得到 'nan'
            raw[col] = raw[col].fillna(MISSING_DEFAULTS[col][0])

    return raw


# --------------------------------------------- 阶段 2：枚举归一（学历 / 学位）

def norm_level(raw_value, mapping: dict, col: str) -> str:
    """校验枚举取值，只返回标准字符串。

    刻意不返回 {"allowed": [...], "above": true} 结构体：
    换算表对每个岗位都一样，存在 9344 条记录里等于重复存 9344 遍（多 1MB）。
    正确做法是放进 meta.json 的 enums，让前端查一次表。
    """
    value = str(raw_value).strip()
    if pd.isna(raw_value) or value not in mapping:
        raise ValueError(f"{col} 出现未映射的取值: {value!r}")
    return value


def normalize_levels(df: pd.DataFrame) -> pd.DataFrame:
    df["学历"] = [norm_level(v, EDU_MAP, "学历") for v in df["学历"]]
    df["学位"] = [norm_level(v, DEGREE_MAP, "学位") for v in df["学位"]]

    # numpy.select 批量换算等级，仅用于统计，不写进 JSON
    df["学历等级"] = np.select(
        [df["学历"] == k for k in EDU_MAP], [min(v[0]) for v in EDU_MAP.values()], default=0)
    df["学位等级"] = np.select(
        [df["学位"] == k for k in DEGREE_MAP],
        [min(v[0]) if v[0] else 0 for v in DEGREE_MAP.values()], default=0)
    return df


# --------------------------------------------------- 阶段 3：专业字段解析
# 实测 4 轮迭代后的规则，14764 个单元格零残留

CODE_TAIL = re.compile(r"^(.*?)[（(]\s*([A-Z]\d{2,6})\s*[)）]\s*$")
BIG_CLASS = re.compile(r"^(\d{2})(.+?类)$")

CODE_NAMES: dict[str, dict] = {}


def smart_split(text: str) -> list[str]:
    """括号感知切分。

    难点：专业名本身含顿号（「人口、资源与环境经济学」）和括号
    （「民商法学（含：劳动法学、社会保障法学）」），所以：
      - 顿号绝不能当分隔符；
      - 只有括号外的 , ， ; ； 才算分隔符。
    """
    parts, buf, depth = [], [], 0
    for ch in text:
        if ch in "（(":
            depth += 1
            buf.append(ch)
        elif ch in "）)":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch in ",，;；" and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))
    return [p.strip() for p in parts if p.strip()]


def parse_majors(text: str) -> tuple[list[str], bool]:
    """返回 (专业代码列表, 该层次是否「不限专业」)。只存代码，名称查 codeNames。"""
    if text is None or str(text).strip().lower() in {"", "nan"}:
        return [], False

    codes, unlimited = [], False
    for seg in smart_split(str(text)):
        if seg in {"/", "-", "—"}:
            continue
        if seg == "不限":
            unlimited = True
            continue

        m = CODE_TAIL.match(seg)
        if m:
            name, code = m.group(1).strip(), m.group(2)
            # A01=门类(3位) A0301=学科(5位) A030201=具体专业(7位)
            level = {3: "门类", 5: "学科", 7: "具体专业"}.get(len(code), "未知")
            CODE_NAMES.setdefault(code, {"name": name, "level": level})
            codes.append(code)
            continue

        m = BIG_CLASS.match(seg)          # 01~21 专业大类，来自附件3-1
        if m:
            code = m.group(1)
            CODE_NAMES.setdefault(code, {"name": m.group(2), "level": "专业大类"})
            codes.append(code)
            continue

        # 实测这里应该是 0；一旦出现说明官方改了写法，必须人工看
        raise ValueError(f"专业字段出现无法解析的片段: {seg!r}  原文: {text!r}")

    return codes, unlimited


# ------------------------------------------------- 阶段 4：其他要求 结构化

def parse_requirements(text: str) -> dict:
    """把一段自由文本的「其他要求」抽成可供筛选的标签，同时保留原文。"""
    if text is None or str(text).strip().lower() in {"", "nan"}:
        return {"text": "", "gender": None, "party": False, "lawCert": False,
                "fullTime": False, "psychTest": False, "targeted": False,
                "minService": None, "ethnicity": None}

    t = str(text).strip()

    gender = None
    if "男性" in t:
        gender = "male"
    if "女性" in t:
        gender = "female"

    party = "中共党员" in t and "非中共党员" not in t

    min_service = None
    m = re.search(r"工作满(\d+)年", t)
    if m:
        min_service = int(m.group(1))

    ethnicity = None
    m = re.search(r"(瑶族|壮族|畲族|回族|满族|苗族|侗族)", t)
    if m:
        ethnicity = m.group(1)

    return {
        "text": t,
        "gender": gender,
        "party": party,
        "lawCert": "法律职业资格" in t,
        "fullTime": "非在职" in t,                      # 要求全日制（普通高等院校毕业生）
        "psychTest": "心理素质测评" in t,
        "targeted": ("服务基层项目" in t) or ("退役大学生士兵" in t),
        "minService": min_service,
        "ethnicity": ethnicity,
    }


# ------------------------------------------------------ 阶段 5：组装单条记录

def build_job(row: pd.Series) -> dict:
    majors: dict[str, list[str]] = {}
    unlimited_levels: list[str] = []
    for key, col in MAJOR_COLS.items():
        codes, unlimited = parse_majors(row.get(col))
        majors[key] = codes
        if unlimited:
            unlimited_levels.append(key)

    hc = pd.to_numeric(row["录用人数"], errors="coerce")
    hc = 0 if pd.isna(hc) else int(hc)

    req = parse_requirements(row.get("其他要求"))

    # 坑：只有公安、监狱戒毒两张表有「是否开展心理素质测评」列，
    # 但县以上/法院/检察院有 15 个岗位在「其他要求」里写明了要测。
    # 只读列会漏掉这 15 个，必须两处取「或」。
    psych = str(row["是否开展心理素质测评"]).strip() == "是" or req["psychTest"]

    system = str(row["系统类别"]).strip()
    region = str(row["考区"]).strip()

    return {
        # --- 身份与归属
        "id": str(row["职位代码"]).strip(),
        "system": system,
        "systemGroup": SYSTEM_GROUP.get(system, "其他"),
        "region": region,
        "regionGroup": REGION_TO_GROUP.get(region, "其他"),
        # --- 单位与岗位
        "unit": str(row["招考单位"]).strip(),
        "unitCode": str(row["单位代码"]).strip(),
        "title": str(row["招考职位"]).strip(),
        "desc": str(row["职位简介"]).strip() if pd.notna(row["职位简介"]) else "",
        "jobType": str(row["职位类型"]).strip(),
        "headcount": hc,
        # --- 门槛条件（枚举只存标准字符串，换算表在 meta.json）
        "education": row["学历"],
        "degree": row["学位"],
        "freshGrad": str(row["是否限应届毕业生报考"]).strip(),
        "exp2y": str(row["是否要求2年以上基层工作经历"]).strip() == "是",
        "psychTest": psych,
        # --- 专业（只存代码；unlimitedLevels 区分「哪个层次不限」）
        "majors": majors,
        "unlimitedLevels": unlimited_levels,
        "majorUnlimited": bool(unlimited_levels),
        # --- 其他要求
        "requirements": req,
    }


# ------------------------------------------------------- 阶段 6：专业参考目录

def build_majors() -> dict:
    """构建专业字典：专业大类 -> 学科 -> 具体专业。"""
    # ---- 6-1 专业大类表：表头在第 3 行，学科横向铺开（研究生4列/本科4列/大专4列）
    big = pd.read_excel(MAJOR_FILE, sheet_name=pick_sheet(MAJOR_FILE, "专业参考目录（专业大类、学科参考目录）"), header=None)
    big = big.iloc[3:, :13].copy()

    categories: dict[str, dict] = {}
    groups = {"postgraduate": range(1, 5), "undergraduate": range(5, 9), "college": range(9, 13)}
    current = None
    for _, row in big.iterrows():
        label = row.iloc[0]
        if pd.notna(label):
            m = re.match(r"(.+?)\s*[（(]\s*(\d{2})\s*[)）]", str(label).replace("\n", ""))
            if m:
                current = m.group(2)
                categories.setdefault(current, {
                    "code": current, "name": m.group(1).strip(),
                    "postgraduate": [], "undergraduate": [], "college": [],
                })
        if current is None:
            continue
        for level_key, cols in groups.items():
            for ci in cols:
                cell = row.iloc[ci]
                if pd.isna(cell):
                    continue
                text = str(cell).strip()
                if text in {"另包括", "具体专业", ""}:
                    continue
                for piece in re.split(r"[、,，;；]", text):
                    piece = piece.strip()
                    if not piece:
                        continue
                    # 代码可能是学科（A0301）也可能是专业硕士（A084010），都要认
                    mm = re.match(r"(.+?)\s*[（(]\s*([A-Z]\d{2,6})\s*[)）]\s*$", piece)
                    if mm:
                        item = {"name": mm.group(1).strip(), "code": mm.group(2)}
                        if item not in categories[current][level_key]:
                            categories[current][level_key].append(item)

    # ---- 6-2 学科对应具体专业：表头在第 4 行，三段各 6 列
    detail = pd.read_excel(MAJOR_FILE, sheet_name=pick_sheet(MAJOR_FILE, "专业参考目录（学科对应具体专业目录）"), header=None)
    blocks = [("研究生", 0), ("本科", 6), ("大专", 12)]
    majors = []
    for level_name, offset in blocks:
        sub = detail.iloc[4:, offset:offset + 6].copy()
        sub.columns = ["门类", "学科代码", "学科名称", "专业代码", "专业名称", "旧专业名称"]
        sub["门类"] = sub["门类"].ffill()
        sub["学科代码"] = sub["学科代码"].ffill()
        sub["学科名称"] = sub["学科名称"].ffill()
        sub = sub[sub["专业代码"].notna()]
        for _, r in sub.iterrows():
            majors.append({
                "code": str(r["专业代码"]).strip(),
                "name": str(r["专业名称"]).strip(),
                "level": level_name,
                "disciplineCode": str(r["学科代码"]).strip() if pd.notna(r["学科代码"]) else None,
                "disciplineName": str(r["学科名称"]).strip() if pd.notna(r["学科名称"]) else None,
                "category": str(r["门类"]).replace("\n", "").strip() if pd.notna(r["门类"]) else None,
                "oldName": str(r["旧专业名称"]).strip() if pd.notna(r["旧专业名称"]) else None,
            })

    return {
        "year": DATA_YEAR,
        "categories": list(categories.values()),
        "majors": majors,
    }


# --------------------------------- 阶段 7：专业方向归类（把 9344 个岗位映射到 21 大类）

def annotate_major_categories(jobs: list[dict], majors: dict) -> None:
    """给每个岗位算出「涉及哪些专业大类」，用于按专业方向筛选与统计。

    三步走：学科 -> 大类（来自附件3-1），具体专业 -> 学科（来自附件3-2），
    再把岗位里每个专业代码往上归。
    """
    disc_to_cat: dict[str, str] = {}
    for cat in majors["categories"]:
        for level in ("postgraduate", "undergraduate", "college"):
            for item in cat[level]:
                disc_to_cat[item["code"]] = cat["code"]

    major_to_disc = {m["code"]: m["disciplineCode"] for m in majors["majors"]}

    def cats_of(code: str) -> set[str]:
        """一个专业代码可能落在哪些专业大类里。

        三种情况：
          1. 岗位写的是学科（A0302）-> 直接查表；
          2. 岗位写的是具体专业（A030201）-> 先找它所属学科，再查大类；
          3. 岗位写的是门类（A01/B08）-> 门类横跨多个大类，按前缀把下属学科的大类全收进来。
        另外岗位还可能直接写「02装备制造类」这种两位数大类，本身就是大类编码，直接用。
        """
        if re.fullmatch(r"\d{2}", code):
            return {code}
        if code in disc_to_cat:
            return {disc_to_cat[code]}
        disc = major_to_disc.get(code)
        if disc:
            return {disc_to_cat[disc]} if disc in disc_to_cat else set()
        return {cat for d, cat in disc_to_cat.items() if d.startswith(code)}

    mapped = 0
    for job in jobs:
        cats: set[str] = set()
        for codes in job["majors"].values():
            for code in codes:
                cats |= cats_of(code)
        job["majorCats"] = sorted(cats)
        if cats:
            mapped += 1
    log(f"  专业方向归类: {mapped}/{len(jobs)} 个岗位已映射到专业大类")


# ------------------------------------------------------- 阶段 8：筛选项预计算

def build_filters(jobs: list[dict], majors: dict) -> dict:
    """把筛选项和计数预先算好，前端只负责渲染，不做统计。"""
    from collections import Counter

    cat_name = {c["code"]: c["name"] for c in majors["categories"]}

    def facet(field: str, order: list[str] | None = None) -> list[dict]:
        cnt = Counter(j[field] for j in jobs)
        if order:
            keys = [k for k in order if k in cnt]
            # 预置列表之外的值必须追加，不能丢。典型场景：「是否限应届」的取值带年份
            # （2026届高校毕业生 → 2027届高校毕业生），官方一改措辞，这批岗位就
            # 会从筛选面板上消失——岗位还在、就是永远筛不出来，最难发现的那种错。
            extra = [k for k, _ in cnt.most_common() if k not in keys]
            if extra:
                log(f"  [筛选项]「{field}」出现未预置取值 {extra}，已追加到末尾")
            keys += extra
        else:
            keys = [k for k, _ in cnt.most_common()]
        return [{"value": k, "count": cnt[k]} for k in keys]

    # 专业大类计数：一个岗位可能涉及多个大类，各算一次
    cat_cnt = Counter()
    for j in jobs:
        for c in j["majorCats"]:
            cat_cnt[c] += 1
    major_categories = [{"code": c, "name": cat_name.get(c, c), "count": cat_cnt[c]}
                        for c in sorted(cat_cnt)]

    return {
        "year": DATA_YEAR,
        "totalJobs": len(jobs),
        "totalHeadcount": sum(j["headcount"] for j in jobs),
        # 换算表给前端做「本科以上是否包含我」这类判断，避免前端再抄一份枚举
        "enums": {
            "education": {k: {"allowed": v[0], "above": v[1], "min": min(v[0]) if v[0] else None}
                          for k, v in EDU_MAP.items()},
            "degree": {k: {"allowed": v[0], "above": v[1], "min": min(v[0]) if v[0] else None}
                       for k, v in DEGREE_MAP.items()},
            "levelRank": {"education": EDU_LEVEL, "degree": DEGREE_LEVEL},
        },
        "system": facet("system", list(SHEETS.keys())),
        "systemGroup": facet("systemGroup", ["党政机关", "乡镇街道", "公检法司"]),
        "regionGroup": facet("regionGroup", ["珠三角", "粤东", "粤西", "粤北"]),
        "region": facet("region"),
        "jobType": facet("jobType"),
        "education": facet("education", list(EDU_MAP.keys())),
        "degree": facet("degree", list(DEGREE_MAP.keys())),
        "freshGrad": facet("freshGrad", ["否", "应届毕业生", f"{DATA_YEAR}届高校毕业生"]),
        "majorCategory": major_categories,
    }


# --------------------------------------------- 阶段 8.4：附件原件（供下载）

DOCS_DIR = ROOT / "docs"

# 官方文件名含全角冒号，做下载链接容易出问题，统一改成英文名；内容一字不动。
# 目标名固定成 attN-xxx + 源文件扩展名，前端的下载链接才不用跟着年度改。
# 源文件按「附件N + 关键词 + 当前年度」匹配，不写死整串文件名。
DOC_KINDS = [
    ("附件1", "职位表", "att1-positions"),
    ("附件2", "报考指南", "att2-guide"),
    ("附件3", "专业参考", "att3-majors"),
    ("附件4", "笔试大纲", "att4-outline"),
    ("附件5", "咨询", "att5-phones"),
]


def _resolve_docs() -> list[tuple[Path, str]]:
    """返回 [(源文件, 目标文件名)]，只取当前年度、且真实存在的附件。"""
    where = raw_dir_for(DATA_YEAR)
    files = {p.name.replace(" ", "").replace("　", ""): p
             for p in where.iterdir() if p.is_file()}
    out: list[tuple[Path, str]] = []
    for prefix, keyword, base in DOC_KINDS:
        hit = next((p for flat, p in files.items()
                    if flat.startswith(prefix) and keyword in flat
                    and str(DATA_YEAR) in flat), None)
        if hit is not None:
            out.append((hit, f"{base}{hit.suffix.lower()}"))
    return out


def sync_docs() -> int:
    """把官方附件复制到 docs/，供页面「下载原件」使用。"""
    DOCS_DIR.mkdir(exist_ok=True)
    n = 0
    for src, dst_name in _resolve_docs():
        dst = DOCS_DIR / dst_name
        # 无条件覆盖。原来只比文件大小，结果 2027 的笔试大纲和 2026 的字节数一样、
        # 内容却不同（md5 不同），于是旧文件被留下了——页面写着「2027 附件」，
        # 用户下到的是 2026 的大纲，且完全看不出来。5 个文件共 4.5MB，每次拷贝不值当省。
        shutil.copy2(src, dst)
        n += 1
    missing = len(DOC_KINDS) - n
    if missing:
        log(f"  [提示] 有 {missing} 个附件在 raw/ 里找不到（不影响构建，但页面下载会缺）")
    return n


def _probe_header(path: Path, sheet: str, must: str, fallback: int) -> int:
    """扫前 8 行找含关键词的表头行。电话表的表头位置逐年不同，不能写死。"""
    probe = pd.read_excel(path, sheet_name=sheet, header=None, nrows=8)
    for i in range(len(probe)):
        cells = [str(x).replace("\n", "").strip() for x in probe.iloc[i].tolist()]
        # 必须整格等于关键词，不能用「包含」：表头上一行往往是「各考区咨询电话」
        # 这样的标题，包含匹配会把它当成表头，结果多读一行、考区数从 21 变 22。
        if any(c == must for c in cells):
            return i
    return fallback


# ------------------------------------------------------ 阶段 8.5：咨询电话
def build_phones() -> dict:
    """附件5 的两张表：各考区咨询电话、省直单位咨询电话。

    官方原表用合并单元格，一个单位可能占多行（下设机构各自有电话），
    所以序号和单位名要向下填充，内设机构单独一列。
    """
    regions = []
    if PHONE_FILE.exists():
        sheet_r = pick_sheet(PHONE_FILE, "各考区咨询电话")
        rdf = pd.read_excel(PHONE_FILE, sheet_name=sheet_r,
                            header=_probe_header(PHONE_FILE, sheet_r, "考区", 2)).dropna(how="all")
        for _, r in rdf.iterrows():
            name = str(r.iloc[0]).strip()
            if not name or name.lower() == "nan":
                continue
            regions.append({
                "region": name,
                "policy": str(r.iloc[1]).replace("\n", " ").strip() if pd.notna(r.iloc[1]) else "",
                "tech": str(r.iloc[2]).replace("\n", " ").strip() if pd.notna(r.iloc[2]) else "",
            })

        sheet_u = pick_sheet(PHONE_FILE, "省直机关及其直属机构咨询电话")
        udf = pd.read_excel(PHONE_FILE, sheet_name=sheet_u,
                            header=_probe_header(PHONE_FILE, sheet_u, "序号", 1)).dropna(how="all")
        udf.columns = ["序号", "单位", "内设机构", "电话"]
        udf["序号"] = udf["序号"].ffill()
        udf["单位"] = udf["单位"].ffill()
        units = []
        for _, r in udf.iterrows():
            phone = str(r["电话"]).strip() if pd.notna(r["电话"]) else ""
            if not phone or phone.lower() == "nan":
                continue
            units.append({
                "no": int(r["序号"]) if pd.notna(r["序号"]) else None,
                "unit": str(r["单位"]).strip(),
                "sub": str(r["内设机构"]).strip() if pd.notna(r["内设机构"]) else "",
                "phone": phone.replace("\n", " ").strip(),
            })
    return {"regions": regions, "units": units}


# ------------------------------------------- 阶段 8.6：合并报名人数快照
#
# 官方口径（见 2026 年公告「四、报考程序」）：
#   10 月 20—22 日，每天 12:00、18:00「发布各职位完成报名的人数」——共 6 次全量；
#   10 月 23 日 12:00、18:00 和 10 月 24 日 9:00 只发布「报考比 >1:200 和 <1:5 的职位」。
# 也就是说：绝大多数岗位，最后一次已知数字停在 10/22 18:00，
# 而报名截止是 10/24 16:00 —— 中间还有约 46 小时的增量没有公开。
# 所以页面上必须写明时点，不能让人误当最终竞争比。

def load_apply_snapshots() -> list[dict]:
    """data/apply/ 下的全部快照，按时间从新到旧。

    注意这里返回的是**列表**而不是一份：快照目录是全局的，等多个年度都导入过之后，
    里面会同时躺着 2026 和 2027 两轮的数据。只取最新那份会让「重建历年」拿错数据。
    """
    if not APPLY_DIR.exists():
        return []
    import json as _json
    snaps = []
    # *_bands.json 是「报考比两端名单」，没有 items，不是人数快照，必须排除
    for f in sorted((f for f in APPLY_DIR.glob("*.json") if not f.name.endswith("_bands.json")),
                    reverse=True):
        snap = _json.loads(f.read_text(encoding="utf-8"))
        snap["_file"] = f.name
        snaps.append(snap)
    return snaps


def previous_snapshot(jobs: list[dict], exclude: str) -> dict | None:
    """上一份「对得上这批岗位」的快照，用来算两个时点之间的增量。

    为什么值得算：报名是动态的，单个时点只能看到「现在多少人」，
    而「6 小时涨了多少」才是判断冷热变化的关键——一个岗位 100 人但在快速变热，
    比一个岗位 300 人已经没人报了更危险。
    """
    for snap in load_apply_snapshots():
        if snap["_file"] == exclude:
            continue
        if _snap_fits(snap, jobs, quiet=True):
            return snap
    return None


def load_final_bands(jobs: list[dict]) -> dict | None:
    """官方「报考比两端名单」，挑对得上这批岗位的最新一份。

    为什么单独处理：官方从报名第 4 天起只发两端（<1:5、>1:200），**不含具体人数**。
    所以它既不能当人数快照用，也不能算缺失——它回答的是另一个问题：
    「这个岗位到最后，是官方认定偏冷、偏热，还是落在中间没公布」。
    对它唯一能下的判断就是所属档位，不要试图还原任何数字。
    """
    if not APPLY_DIR.exists():
        return None
    import json as _json
    files = sorted(APPLY_DIR.glob("*_bands.json"), reverse=True)
    for f in files:
        band = _json.loads(f.read_text(encoding="utf-8"))
        codes = set(band.get("below5", [])) | set(band.get("above200", []))
        if not codes:
            continue
        hit = sum(1 for j in jobs if j["id"] in codes)
        # 和人数快照同一套判断：对不上就说明是别的年度，宁可不用
        if hit / max(1, len(codes)) < 0.5:
            continue
        band["_file"] = f.name
        band["_hit"] = hit
        return band
    return None


def attach_final_bands(jobs: list[dict], band: dict | None) -> dict:
    """给岗位打上官方最终档位：below5 / above200 / None（中间段，官方未公布）。"""
    if band is None:
        for j in jobs:
            j["finalBand"] = None
        return {"available": False}
    below = set(band.get("below5", []))
    above = set(band.get("above200", []))
    n_b = n_a = 0
    for j in jobs:
        if j["id"] in below:
            j["finalBand"] = "below5"
            n_b += 1
        elif j["id"] in above:
            j["finalBand"] = "above200"
            n_a += 1
        else:
            j["finalBand"] = None
    log(f"  最终档位 {band['at']}：低于 1:5 {n_b} 个 / 超过 1:200 {n_a} 个 / "
        f"其余 {len(jobs) - n_b - n_a} 个落在中间段（官方未公布）")
    return {
        "available": True,
        "at": band["at"],
        "label": band.get("label", ""),
        "source": band.get("source", ""),
        "below5": n_b,
        "above200": n_a,
        "middle": len(jobs) - n_b - n_a,
    }


def pick_snapshot(jobs: list[dict]) -> dict | None:
    """挑「对得上这批岗位」的最新一份快照。

    为什么不直接拿最新的：换年度后 data/apply/ 里新旧两份并存，
    拿 2027 的快照去合 2026 的岗位表匹配度是 0，会被 _snap_fits 判掉、
    结果 2026 变成「无报名数据」——历年页上它那份真实数字就凭空消失了。
    所以按时间从新到旧试，第一份能对上的就是它的。
    """
    for snap in load_apply_snapshots():
        if _snap_fits(snap, jobs):
            return snap
    return None


def _snap_fits(snap: dict | None, jobs: list[dict], quiet: bool = False) -> dict | None:
    """这份快照是不是这一年度的岗位表里的数据。

    data/apply/ 是全局目录，换年度后去年那份快照还躺在里面。职位代码每年重排，
    拿旧快照合并新年度岗位表，能对上的概率接近 0，然后会被「覆盖率 ≥99%」拦下来、
    整个构建失败——报错信息还容易误导人以为是数据坏了。
    这里先做一次廉价体检：对得上的岗位不到一半，就判定不是同一轮，直接不用。
    """
    if not snap:
        return snap
    ids = {j["id"] for j in jobs}
    hit = sum(1 for k in snap.get("items", {}) if k in ids)
    ratio = hit / max(1, len(jobs))
    if ratio < 0.5:
        if not quiet:
            log(f"  [跳过] 快照 {snap.get('_file', '?')} 只对上 {hit}/{len(jobs)} 个岗位"
                f"（{ratio * 100:.0f}%），判定不属于 {DATA_YEAR} 年度，本次不合并")
        return None
    return snap


def attach_apply(jobs: list[dict], snap: dict | None) -> dict:
    """把快照里的报名人数贴到岗位记录上。竞争比不存——由 报名人数/录用人数 现算，避免两处不一致。"""
    if snap is None:
        for j in jobs:
            j["applied"] = None
        log("  [跳过] data/apply/ 下没有快照，岗位不含报名人数（非报名期属正常）")
        return {"available": False}

    items = snap["items"]
    hit = 0
    for j in jobs:
        n = items.get(j["id"])
        j["applied"] = n
        if n is not None:
            hit += 1

    total = sum(items.get(j["id"], 0) for j in jobs)
    log(f"  快照 {snap['at']}：匹配 {hit}/{len(jobs)} 个岗位，报名合计 {total} 人")

    # 与快照自己声明的总量对齐，防止导入时截断/错列
    if hit and total != snap["totalApplied"]:
        log(f"  [警告] 合并后总量 {total} ≠ 快照声明 {snap['totalApplied']}")

    return {
        "available": True,
        "at": snap["at"],
        "label": snap.get("label", ""),
        "source": snap.get("source", ""),
        "sourceFile": snap.get("sourceFile", ""),
        "file": snap["_file"],
        "matched": hit,
        "totalApplied": total,
        "covered": round(100 * hit / len(jobs), 1),
        # 官方在报名期内只在这几个时点发全量，之后只发两端极端值。
        # 由快照自己声明，别在页面里写死——换个年度就错了。
        "finalFull": bool(snap.get("finalFull")),
    }


# ----------------------------------------------------------- 阶段 9：校验

def _prev_stats() -> dict:
    """上一次构建的规模，用来判断本次是「正常增减」还是「解析漏了」。

    只读 data/ 里已有的产物，读不到就当首次构建。
    """
    out: dict = {}
    mp = DATA_DIR / "meta.json"
    if mp.exists():
        try:
            out["jobs"] = int(json.loads(mp.read_text(encoding="utf-8")).get("totalJobs") or 0)
        except Exception:
            pass
    jp = DATA_DIR / "majors.json"
    if jp.exists():
        try:
            out["cats"] = len(json.loads(jp.read_text(encoding="utf-8")).get("categories") or [])
        except Exception:
            pass
    return out


def validate(jobs: list[dict], majors: dict, apply_info: dict) -> dict:
    ids = [j["id"] for j in jobs]
    dup = len(ids) - len(set(ids))
    no_major = sum(1 for j in jobs if not j["majorUnlimited"] and not any(j["majors"].values()))
    bad_region = sorted({j["region"] for j in jobs} - GD_CITIES)
    zero_head = sum(1 for j in jobs if j["headcount"] <= 0)
    psych_conflict = sum(1 for j in jobs
                         if "心理素质测评" in j["requirements"]["text"] and not j["psychTest"])
    no_group = sum(1 for j in jobs if j["regionGroup"] == "其他" or j["systemGroup"] == "其他")
    no_cat = sum(1 for j in jobs if not j["majorCats"] and not j["majorUnlimited"])

    bad_applied = sum(1 for j in jobs if j["applied"] is not None and j["applied"] < 0)

    # 规模校验不写死数字：换年度后岗位数本来就会变。真正的判据是「和上一次构建比
    # 有没有离谱地少」——漏读表头、漏一个 sheet、合并单元格塌陷，都会让总数断崖下跌。
    prev = _prev_stats()
    if prev.get("jobs"):
        delta = (len(jobs) - prev["jobs"]) / prev["jobs"] * 100
        jobs_expect = f"上一年度 {prev['jobs']}，变化 {delta:+.1f}%"
        if abs(delta) > 40:
            log(f"  [警告] 岗位数变化超过 40%，请确认没有漏读工作表或表头行")
    else:
        jobs_expect = "首次构建，无对照"
    if prev.get("cats"):
        d = len(majors["categories"]) - prev["cats"]
        cats_expect = f"上一年度 {prev['cats']} 类，变化 {d:+d}"
    else:
        cats_expect = "首次构建，无对照"

    checks = [
        ("岗位总数", len(jobs), jobs_expect),
        ("职位代码重复数", dup, "应为 0"),
        ("无任何专业条件的岗位", no_major, "应为 0"),
        ("考区不在广东21市内的值", bad_region or "无", "应为空"),
        ("录用人数<=0 的岗位", zero_head, "应为 0"),
        ("心理测评口径冲突", psych_conflict, "应为 0"),
        ("区域/系统未归类", no_group, "应为 0"),
        ("专业方向未归类（且非不限）", no_cat, "应为 0"),
        ("专业条目数", len(majors["majors"]), ">1500"),
        ("专业大类数", len(majors["categories"]), cats_expect),
        ("报名人数为负的岗位", bad_applied, "应为 0"),
        ("报名数据覆盖率", f'{apply_info["covered"]}%' if apply_info["available"] else "无快照",
         "有快照时应 ≥99%"),
    ]
    for name, value, expect in checks:
        log(f"  [校验] {name}: {value}  ({expect})")

    if dup or no_major or bad_region or zero_head or psych_conflict or no_group or no_cat or bad_applied:
        raise SystemExit("校验未通过，已终止。请检查上面标记的异常项。")

    if apply_info["available"] and apply_info["covered"] < 99:
        raise SystemExit(f"报名数据覆盖率过低: {apply_info['covered']}%，请检查快照与岗位表是否为同一年度")

    return {"totalJobs": len(jobs), "totalHeadcount": sum(j["headcount"] for j in jobs)}



# ------------------------------------------------------------------ 输出

def write_outputs(jobs, majors, filters, policy, meta, out_dir: Path | None = None) -> None:
    """同时输出 .json（给 Python 工具用）和 .js（给浏览器用）。

    为什么要 .js：直接双击打开 index.html 时，浏览器会用 file:// 协议，
    fetch() 读本地 json 会被 CORS 拦死，页面一片空白——这是最容易卡住新手的地方。
    改成 window.__JOBS = [...] 这种普通脚本，双击就能跑，放静态托管也一样能用。
    """
    out = out_dir or DATA_DIR
    out.mkdir(parents=True, exist_ok=True)
    # 变量名要带年度后缀：多个年度的 jobs.js 若都写成 window.__JOBS，
    # 后加载的会把前一个覆盖掉，年份切换就成了摆设。
    # 最新一轮保持原名（现有前端依赖），历史年度加 _<年度>。
    sfx = "" if DATA_YEAR == _latest_year() else f"_{DATA_YEAR}"
    payloads = {
        "jobs": (f"__JOBS{sfx}", jobs),
        "majors": (f"__MAJORS{sfx}", majors),
        "filters": (f"__FILTERS{sfx}", filters),
        "policy": (f"__POLICY{sfx}", policy),
    }
    for name, (var, obj) in payloads.items():
        text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
        (out / f"{name}.json").write_text(text, encoding="utf-8")
        (out / f"{name}.js").write_text(f"window.{var}={text};", encoding="utf-8")
        log(f"  {name}.json {len(text.encode())/1024:.0f} KB  (另有 .js 版给浏览器用)")

    meta_text = json.dumps(meta, ensure_ascii=False, indent=2)
    (out / "meta.json").write_text(meta_text, encoding="utf-8")


# ------------------------------------------------------------------ 主流程

def main() -> None:
    if not JOB_FILE.exists():
        raise SystemExit(f"找不到职位表: {JOB_FILE}")

    log(f"数据年度 {DATA_YEAR}｜职位表 {JOB_FILE.name}")
    for note in SHEET_NOTES:
        log(f"  [差异] {note}")
    if DATA_YEAR != BASELINE_YEAR:
        log(f"  [换年度] 基线是 {BASELINE_YEAR}，{DATA_YEAR} 的结构若有变化请看上面的差异提示")

    log("阶段 1 读取并对齐 6 张表")
    raw = load_jobs()
    log(f"  合计 {len(raw)} 行")

    log("阶段 2 枚举归一")
    df = normalize_levels(raw)

    log("阶段 3-5 解析专业与其他要求并组装记录")
    jobs = [build_job(r) for _, r in df.iterrows()]
    log(f"  产出 {len(jobs)} 条岗位记录")

    log("阶段 6 构建专业参考目录")
    majors = build_majors()
    majors["codeNames"] = CODE_NAMES
    log(f"  具体专业 {len(majors['majors'])} 条, 专业大类 {len(majors['categories'])} 个, "
        f"代码对照 {len(CODE_NAMES)} 条")

    log("阶段 7 专业方向归类")
    annotate_major_categories(jobs, majors)

    log("阶段 8 预计算筛选项")
    filters = build_filters(jobs, majors)
    log(f"  筛选项: 系统 {len(filters['system'])} 类, 地区 {len(filters['region'])} 市, "
        f"专业大类 {len(filters['majorCategory'])} 个")

    log("阶段 8.4 同步附件原件到 docs/")
    if DATA_YEAR == _latest_year():
        n_docs = sync_docs()
    else:
        n_docs = 0
        log("  历史年度不动 docs/（那份原件属于最新一轮，页面底部下载用）")
    log(f"  {n_docs} 个附件已就位")

    log("阶段 8.5 咨询电话")
    phones = build_phones()
    log(f"  考区 {len(phones['regions'])} 个, 省直单位 {len(phones['units'])} 条")

    log("阶段 8.6 合并报名人数快照")
    # 不再按「是不是最新年度」来决定合不合并，改成让数据自己说话：
    # 快照对得上这一年度的岗位，就合并；对不上（换年度后旧快照还在）就跳过。
    # 好处是 2026 归档成历史年度后，它自己那份真实报名数依然能带进 data/years/2026。
    snap = pick_snapshot(jobs)
    apply_info = attach_apply(jobs, snap)
    # 官方最终档位（报名第 4 天起只有两端名单，不含人数）
    apply_info["bands"] = attach_final_bands(jobs, load_final_bands(jobs))

    # 两个时点之间的增量：只算全局合计与「上一时点」，逐岗位增量由前端按需计算
    if snap:
        prev = previous_snapshot(jobs, snap["_file"])
        if prev:
            prev_total = sum(prev.get("items", {}).get(j["id"], 0) for j in jobs)
            cur_total = sum(j["applied"] for j in jobs if j["applied"] is not None)
            apply_info["prevAt"] = prev.get("at", "")
            apply_info["prevTotal"] = prev_total
            log(f"  较上一时点 {prev.get('at')}：{prev_total:,} → {cur_total:,}"
                f"（{cur_total - prev_total:+,}）")

    log("阶段 9 校验")
    meta = validate(jobs, majors, apply_info)

    # 「考区数必须等于 21」这个断言太死：咨询电话表会随年度增加考区
    # （2025 年度就有 22 个），岗位表那 21 市才是硬的。少了才是异常，多了只提示。
    if len(phones["regions"]) < len(GD_CITIES):
        raise SystemExit(f"咨询电话考区数偏少: {len(phones['regions'])} < {len(GD_CITIES)}")
    if len(phones["regions"]) > len(GD_CITIES):
        log(f"  [提示] 咨询电话表有 {len(phones['regions'])} 个考区，岗位表为 {len(GD_CITIES)} 市，多出的是官方额外考区")

    meta.update({
        "year": DATA_YEAR,
        "builtAt": pd.Timestamp.now().strftime("%Y-%m-%d %H:%M:%S"),
        "source": JOB_FILE.name,
        "apply": apply_info,
        "inferredColumns": INFERRED,
        "enums": {
            "education": {k: {"allowed": v[0], "above": v[1], "min": min(v[0]) if v[0] else None}
                          for k, v in EDU_MAP.items()},
            "degree": {k: {"allowed": v[0], "above": v[1], "min": min(v[0]) if v[0] else None}
                       for k, v in DEGREE_MAP.items()},
            "levelRank": {"education": EDU_LEVEL, "degree": DEGREE_LEVEL},
            "regionGroup": REGION_GROUP,
            "systemGroup": SYSTEM_GROUP,
            "jobType": sorted({j["jobType"] for j in jobs}),
        },
        "log": report,
    })

    # 报名人数统计：前端结果条与排序都要用，预计算一次，不让浏览器现算全量
    applied = [j["applied"] for j in jobs if j["applied"] is not None]
    if applied:
        total_applied = sum(applied)
        ratios = [j["applied"] / j["headcount"] for j in jobs
                  if j["applied"] is not None and j["headcount"] > 0]
        top = max((j for j in jobs if j["applied"] is not None and j["headcount"] > 0),
                  key=lambda j: j["applied"] / j["headcount"])
        filters["apply"] = dict(apply_info, available=True,
                                totalApplied=total_applied,
                                avgRatio=round(total_applied / meta["totalHeadcount"], 2),
                                maxRatio=round(max(ratios), 1),
                                maxRatioJob={"id": top["id"], "unit": top["unit"],
                                             "title": top["title"], "applied": top["applied"]},
                                zeroCount=sum(1 for v in applied if v == 0),
                                headcount=meta["totalHeadcount"])
    else:
        filters["apply"] = {"available": False}

    # 最新一轮仍写 data/（前端老路径不动）；历史年度写到 data/years/<年>/
    out_dir = DATA_DIR if DATA_YEAR == _latest_year() else DATA_DIR / "years" / str(DATA_YEAR)
    write_outputs(jobs, majors, filters, phones, meta, out_dir)
    log(f"\n完成。总岗位 {meta['totalJobs']}，总录用 {meta['totalHeadcount']} 人。")


if __name__ == "__main__":
    main()
