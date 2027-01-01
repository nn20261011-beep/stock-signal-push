# -*- coding: utf-8 -*-
"""补齐 pool_history.json 缺失交易日（同花顺 limit_up_pool 历史接口）。"""
import json, urllib.request, time, os, sys
from datetime import date, timedelta

BT = os.environ.get('BACKTEST_DIR') or r'C:\Users\18726\WorkBuddy\2026-08-20-22-23-31\stock-tracker\backtest'
PF = os.path.join(BT, 'pool_history.json')
UA = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://data.10jqka.com.cn/'}
F = '199112,10,9001,330323,330324,330325,9002,330329,133971,133970,1968584,3475914,9003,9004'

def fetch_day(d):
    rows = []
    for page in range(1, 6):
        u = ('https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool?page=%d&limit=200&field=%s'
             '&filter=HS,GEM2STAR&order_field=330324&order_type=0&date=%s' % (page, F, d.replace('-', '')))
        got = None
        for att in range(3):
            try:
                r = urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=20).read().decode('utf-8', 'ignore')
                j = json.loads(r)
                got = (j.get('data') or {}).get('info') or []
                break
            except Exception as e:
                time.sleep(1.5 * (att + 1))
        if got is None:
            return None
        rows.extend(got)
        if len(got) < 200:
            break
        time.sleep(0.2)
    return rows

def main():
    h = json.load(open(PF, encoding='utf-8'))
    days = h['days']
    have = set(days.keys())
    # 从最后一天次日到今天的所有工作日
    last = max(have)
    d0 = date.fromisoformat(last) + timedelta(days=1)
    d1 = date(2026, 12, 31)
    todo = []
    cur = d0
    while cur <= d1:
        if cur.weekday() < 5 and cur.isoformat() not in have:
            todo.append(cur.isoformat())
        cur += timedelta(days=1)
    print('待补交易日数:', len(todo), todo[:3], '...', todo[-3:] if todo else '')
    added = 0; failed = []
    for d in todo:
        rows = fetch_day(d)
        if rows is None:
            failed.append(d); print('  FAIL', d, flush=True); continue
        if not rows:
            print('  empty(非交易日?)', d, flush=True); continue
        # 保持与原记录同构：补 _src=ths
        cleaned = []
        for x in rows:
            rec = dict(x)
            rec['_src'] = 'ths'
            cleaned.append(rec)
        days[d] = cleaned
        added += 1
        print('  +', d, len(cleaned), flush=True)
        time.sleep(0.25)
    # 更新 meta
    meta = h.get('meta') or {}
    meta['fill_20270101'] = '同花顺 dataapi limit_up_pool 补齐 2026-11-09~2026-12-31（_src=ths）'
    h['meta'] = meta
    tmp = PF + '.tmp'
    json.dump(h, open(tmp, 'w', encoding='utf-8'), ensure_ascii=False)
    os.replace(tmp, PF)
    print('写入完成: days=%d added=%d failed=%s' % (len(days), added, failed))

if __name__ == '__main__':
    main()
