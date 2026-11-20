import pandas as pd, sys, re, os
from collections import Counter
sys.stdout.reconfigure(encoding='utf-8')
# 直接复用 build_data 的文件/表头探测，别在这里再抄一份年份和行号
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_data as B
f = str(B.JOB_FILE)
SHEETS = B.SHEETS
drop = ['职位简介', '招考职位', '招考单位']
toks = Counter()
for s, h in SHEETS.items():
    df = pd.read_excel(f, sheet_name=s, header=h).dropna(how='all')
    df = df[df['职位代码'].notna()]
    print(f'=== {s}  {len(df)} 行')
    for col in ['职位类型', '学历', '学位', '是否要求2年以上基层工作经历', '是否限应届毕业生报考', '是否开展心理素质测评', '考区']:
        if col not in df.columns:
            print(f'  {col}: [缺列]'); continue
        vc = df[col].astype(str).str.strip().value_counts()
        print(f'  {col}: ' + ' | '.join(f'{k}={v}' for k, v in vc.items()))
    if '其他要求' in df.columns:
        for v in df['其他要求'].dropna().astype(str):
            for t in re.split(r'[;；]', v):
                t = t.strip()
                if t and t.lower() != 'nan':
                    toks[t[:28]] += 1

print('\n=== 其他要求 高频片段 TOP25')
for k, n in toks.most_common(25):
    print(f'  {n:5d}  {k}')
print(f'\n其他要求 片段种类数: {len(toks)}')
