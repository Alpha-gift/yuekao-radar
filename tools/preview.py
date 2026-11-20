"""人工抽查工具：把 jobs.json 里的代码还原成中文打印出来。

清洗完不能只看"校验通过"，必须用眼睛看几条真实数据对不对。
用法：python tools/preview.py [数量]
"""
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

DATA = Path(__file__).resolve().parent.parent / "data"
jobs = json.loads((DATA / "jobs.json").read_text(encoding="utf-8"))
majors = json.loads((DATA / "majors.json").read_text(encoding="utf-8"))
meta = json.loads((DATA / "meta.json").read_text(encoding="utf-8"))

CN = majors["codeNames"]
LEVEL_NAME = {"postgraduate": "研究生", "undergraduate": "本科", "college": "大专"}


def show(job: dict) -> None:
    print("=" * 78)
    print(f"{job['system']} | {job['region']} | 招 {job['headcount']} 人 | {job['id']}")
    print(f"  单位  {job['unit']}（{job['unitCode']}）")
    print(f"  职位  {job['title']}")
    print(f"  简介  {job['desc'][:50]}")
    print(f"  类型  {job['jobType']}")
    print(f"  学历  {job['education']}   学位 {job['degree']}   应届 {job['freshGrad']}")
    print(f"  基层经历 {job['exp2y']}   心理测评 {job['psychTest']}")
    if job["majorUnlimited"]:
        print("  专业  【不限】")
    for key, codes in job["majors"].items():
        if not codes:
            continue
        names = [f"{CN.get(c, {}).get('name', '?')}({c})" for c in codes]
        print(f"  专业·{LEVEL_NAME[key]}  {' / '.join(names)}")
    r = job["requirements"]
    if r["text"]:
        flags = [k for k in ("party", "lawCert", "fullTime", "psychTest", "targeted") if r[k]]
        print(f"  其他  {r['text'][:60]}")
        print(f"        性别={r['gender']} 党员={r['party']} 法考={r['lawCert']} "
              f"全日制={r['fullTime']} 服务期满={r['minService']} 民族={r['ethnicity']}")


n = int(sys.argv[1]) if len(sys.argv) > 1 else 3
print(f"共 {len(jobs)} 条，抽查前 {n} 条：")
for job in jobs[:n]:
    show(job)

print("\n" + "=" * 78)
print("统计")
from collections import Counter

print(f"  总岗位 {meta['totalJobs']}，总录用 {meta['totalHeadcount']} 人")
print(f"  系统分布 {dict(Counter(j['system'] for j in jobs))}")
print(f"  专业不限 {sum(1 for j in jobs if j['majorUnlimited'])} 个")
print(f"  限男性 {sum(1 for j in jobs if j['requirements']['gender'] == 'male')} 个，"
      f"限女性 {sum(1 for j in jobs if j['requirements']['gender'] == 'female')} 个")
print(f"  要求党员 {sum(1 for j in jobs if j['requirements']['party'])} 个")
print(f"  要求法考 {sum(1 for j in jobs if j['requirements']['lawCert'])} 个")
print(f"  仅限2026届 {sum(1 for j in jobs if j['freshGrad'] == '2026届高校毕业生')} 个")
print(f"  补列说明 {meta['inferredColumns']}")
