"""公告监控的「总控」：跑一次就知道该不该提醒、该排哪些任务。

为什么不让自动化任务的提示词直接写这些逻辑：
    定时任务每次运行都是一次独立会话，提示词本身就是唯一的程序。
    把日期推算、任务参数、口径红线全塞进提示词，改一次要改好几处，
    而且没法测试。这里的做法是——逻辑留在代码里（可测、可 diff），
    提示词只做一件事：跑这个脚本，把它说的照做。

它输出三种东西：
    1. 给人看的一段结论（未发布就一句话，发布就给完整信息）
    2. data/watch/pending-actions.json —— 需要用 automation_update 创建的任务参数
    3. data/watch/announcement-<year>.json —— 监控状态本身

用法：
    python tools/monitor.py --year 2027
    python tools/monitor.py --year 2027 --mark-created    # 建完任务后打标记，防重复创建
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import watch_announcement as watcher  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
WATCH = ROOT / "data" / "watch"
PY = r"C:\Users\Andy\.workbuddy\binaries\python\envs\default\Scripts\python.exe"
CWD = str(ROOT)

# 报名人数抓取任务的提示词模板。占位符只有 {hour}，其余靠运行时取「当天」——
# 这样一条任务能覆盖报名期里的每一天，不必为每个日期各建一条。
FETCH_PROMPT = """抓取广东省{t}年公务员考试「{hour} 点」发布的各职位报名人数，并存到本地。

工作目录：{cwd}

第一步：确认时点。取当前日期（北京时间），本次时点为「当天 {hour:02d}:00」，
例如今天是 2027-10-21，本次就是 2027-10-21 {hour:02d}:00。

第二步：运行
  cd /d "{cwd}" && {py} tools/fetch_apply.py --at "<该时点，格式 YYYY-MM-DD HH:MM>"

第三步：按脚本输出回复，不要自己重新计算数字：
- 成功：报告报名合计、较上次增量、新增最多的岗位、无人报名岗位数、与岗位表匹配率。
- 输出含「中止：内容与已存的」→ 第三方页面还没换新一期。等 20 分钟重跑一次；
  仍失败就回复「本次未取到，稍后补」，并附兜底命令：
  python tools/import_apply.py raw/apply/xxx.xlsx --at "<该时点>"
- 输出含「没有找到可下载的表格」→ 同上处理。
- 匹配率低于 99% → 明确警告「快照年度与当前岗位表不一致，已存档但未合并」，
  并说明需先把 {t} 年度职位表放进 raw/ 再跑 python tools/build_data.py 重建
  （年份和文件名会自动识别，不需要改代码）。

口径红线：这是报名过程中的数据。官方从不公布报名截止后的最终报名人数，
最后一期全量停在报名第 3 天 18:00，因此不得把任何数字称为最终竞争比。
不得尝试代替用户登录官方系统或绕过验证。""".strip()

OPEN_PROMPT = """广东省{t}年考试录用公务员报名今天开始。

{cwd} 这个项目里已有岗位筛选工具，报名入口与政策文件在页面底部。

要说的内容：
1) 报名时间：{start} 至 {end}，入口 https://ggfw.hrss.gd.gov.cn/gwyks/index.do
2) 今天 {h12} 与 {h18} 会发布第一次各职位报名人数（官方一轮共 {n} 次全量）
3) 提醒准备：身份证、学历学位证书（应届生准备学籍在线验证）、专业对照附件3 确认专业代码
4) 一句话提醒：报名期内人数会持续增长，早期数据偏冷是常态，别据此下结论

不要展开解释流程，不要复述历史对话。""".strip()


def log(msg: str = "") -> None:
    print(msg, flush=True)


def build_actions(state: dict) -> list[dict]:
    """根据公告状态算出需要创建的任务。已经过期的不排。"""
    reg = state.get("registration") or {}
    points = state.get("timePoints") or []
    if not reg or not points:
        return []

    now = datetime.now()
    start = datetime.strptime(reg["start"], "%Y-%m-%d %H:%M")
    end = datetime.strptime(reg["end"], "%Y-%m-%d %H:%M")
    last_point = datetime.strptime(points[-1], "%Y-%m-%d %H:%M")
    if now > end:
        return []

    year = state["targetYear"]
    actions: list[dict] = []

    # 1. 报名开始提醒：只在报名尚未开始时排（公告与报名同日会来不及）
    if now < start - timedelta(minutes=20):
        actions.append({
            "kind": "once",
            "name": f"广东省考{year}·报名开始提醒",
            "scheduledAt": (start - timedelta(minutes=20)).strftime("%Y-%m-%dT%H:%M"),
            "prompt": OPEN_PROMPT.format(
                t=year, cwd=CWD,
                start=reg["start"], end=reg["end"],
                h12="12:00", h18="18:00", n=len(points),
            ),
        })

    # 2. 报名人数抓取：每个整点一小时一条，覆盖报名期到最后一个全量时点
    for hour in sorted({datetime.strptime(p, "%Y-%m-%d %H:%M").hour for p in points}):
        actions.append({
            "kind": "recurring",
            "name": f"广东省考{year}·报名人数抓取 {hour:02d}:05",
            "rrule": f"FREQ=DAILY;BYHOUR={hour};BYMINUTE=5",
            "validFrom": start.strftime("%Y-%m-%d"),
            "validUntil": last_point.strftime("%Y-%m-%d"),
            "prompt": FETCH_PROMPT.format(t=year, hour=hour, cwd=CWD, py=PY),
        })
    return actions


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int, default=datetime.now().year + 1)
    ap.add_argument("--mark-created", action="store_true", help="任务已创建，打标记防重复")
    args = ap.parse_args()

    path = WATCH / f"announcement-{args.year}.json"

    if args.mark_created:
        state = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        state["automationsCreated"] = True
        state["automationsCreatedAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        path.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
        log(f"已标记 automationsCreated：{path.relative_to(ROOT)}")
        return

    try:
        state = watcher.check(args.year)
    except Exception as e:
        log(f"监控未完成：网络异常（{e.__class__.__name__}）。稍后重试即可，无需人工处理。")
        return

    WATCH.mkdir(parents=True, exist_ok=True)
    prev = {}
    if path.exists():
        try:
            prev = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            prev = {}
    if prev.get("automationsCreated"):
        state["automationsCreated"] = True
        state["automationsCreatedAt"] = prev.get("automationsCreatedAt")
    path.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")

    now = datetime.now().strftime("%Y-%m-%d %H:%M")

    if state["status"] == "not_published":
        log(f"{args.year} 广东省考公告仍未发布（{now} 已核查，{state.get('note', '')}）")
        (WATCH / "pending-actions.json").unlink(missing_ok=True)
        return

    if state["status"] == "unknown":
        log(f"本次核查失败：{state.get('note', '原因未知')}。稍后重试，无需人工处理。")
        return

    # ---- 已发布
    reg = state.get("registration") or {}
    points = state.get("timePoints") or []
    log(f"广东省{args.year}年考试录用公务员公告已发布。")
    log(f"公告原文：{state.get('announcementUrl', '')}")
    if reg:
        log(f"报名时间：{reg['start']} → {reg['end']}")
        start = datetime.strptime(reg["start"], "%Y-%m-%d %H:%M")
        days = (start.date() - datetime.now().date()).days
        if 0 <= days <= 3:
            log(f"距报名开始 {days} 天，报名首日 {start:%m月%d日}。")
        if datetime.now() >= start:
            log("报名已经开始，请直接前往报名入口，不要等待提醒。")
    log(f"报名人数发布时点共 {len(points)} 个：")
    for p in points:
        log(f"  · {p}")
    if state.get("plannedHires"):
        log(f"计划招考：{state['plannedHires']} 名")
    if state.get("timePointsSource") != "announcement":
        log("注意：以上时点为按历年惯例推定，公告正文未写清，请人工核对。")
    if state.get("note"):
        log(f"说明：{state['note']}")

    actions = build_actions(state)
    if state.get("automationsCreated"):
        log("提醒与抓取任务此前已排期，本次不再重复创建。")
        (WATCH / "pending-actions.json").unlink(missing_ok=True)
        return

    if not actions:
        log("报名区间已过或不完整，未排任何提醒任务。")
        (WATCH / "pending-actions.json").unlink(missing_ok=True)
        return

    (WATCH / "pending-actions.json").write_text(
        json.dumps(actions, ensure_ascii=False, indent=1), encoding="utf-8")
    log("")
    log(f"待创建任务 {len(actions)} 个（参数见 data/watch/pending-actions.json）：")
    for a in actions:
        when = a.get("scheduledAt") or f"{a.get('rrule')}（{a.get('validFrom')}~{a.get('validUntil')}）"
        log(f"  · {a['name']}　{when}")


if __name__ == "__main__":
    main()
