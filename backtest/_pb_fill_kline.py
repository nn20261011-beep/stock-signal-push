# -*- coding: utf-8 -*-
"""更新 kline_cache 到 2026-12-31（新浪日线，按 11-06 收盘对齐前复权系数）；
并补齐 pool_history 新出现的票（datalen=1970 全量）。"""
import json, os, urllib.request, time, sys
from concurrent.futures import ThreadPoolExecutor, as_completed

BT = os.environ.get('BACKTEST_DIR') or r'C:\Users\18726\WorkBuddy\2026-08-20-22-23-31\stock-tracker\backtest'
KC = os.path.join(BT, 'kline_cache')
PF = os.path.join(BT, 'pool_history.json')
LAST_CACHE_DAY = '2026-11-06'
NEW_DAY = '2026-12-31'
UA = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn'}

def sget(code, n):
    sym = ('sh' if code[:1] == '6' else ('sz' if code[:1] in '03' else 'bj')) + code
    u = ('https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketData.getKLineData'
         '?symbol=%s&scale=240&ma=no&datalen=%d' % (sym, n))
    for att in range(3):
        try:
            r = urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=20).read().decode('utf-8', 'ignore')
            j = json.loads(r)
            if isinstance(j, list):
                return j
        except Exception:
            time.sleep(0.8 * (att + 1))
    return None

def update_one(fn):
    code = fn.split('_')[0]
    fp = os.path.join(KC, fn)
    try:
        j = json.load(open(fp, encoding='utf-8'))
    except Exception as e:
        return ('ERRREAD', fn, str(e))
    bars = j.get('bars') or []
    if not bars:
        return ('EMPTY', fn, '')
    last = bars[-1]
    if last[0] >= NEW_DAY:
        return ('SKIP', fn, '')
    rows = sget(code, 130)
    if not rows:
        return ('FAIL', fn, '')
    # 找对齐日：cache 最后一天在 sina 数据中的 close
    match = next((x for x in rows if x['day'] == last[0]), None)
    factor = 1.0
    if match:
        try:
            sc = float(match['close']); cc = float(last[2])
            if sc > 0 and abs(cc / sc - 1) > 0.002:
                factor = cc / sc
        except Exception:
            pass
    added = 0
    idx = {b[0] for b in bars}
    for x in rows:
        d = x['day']
        if d <= last[0] or d in idx:
            continue
        try:
            o = round(float(x['open']) * factor, 3)
            c = round(float(x['close']) * factor, 3)
            h = round(float(x['high']) * factor, 3)
            l = round(float(x['low']) * factor, 3)
            v = round(float(x['volume']) / 100.0, 1)
        except Exception:
            continue
        bars.append([d, o, c, h, l, v])
        added += 1
    if added:
        bars.sort(key=lambda b: b[0])
        j['bars'] = bars
        j['ts'] = int(time.time() * 1000)
        j['src'] = (j.get('src') or '') + '+sina_20270101'
        tmp = fp + '.tmp'
        json.dump(j, open(tmp, 'w', encoding='utf-8'), ensure_ascii=False)
        os.replace(tmp, fp)
        return ('ADD', fn, 'n=%d factor=%.4f' % (added, factor))
    return ('NOADD', fn, 'factor=%.4f' % factor)

def update_new_code(code):
    fp = os.path.join(KC, code + '_300.json')
    rows = sget(code, 1970)
    if not rows:
        return ('FAIL', code, '')
    bars = []
    for x in rows:
        try:
            bars.append([x['day'], round(float(x['open']), 3), round(float(x['close']), 3),
                         round(float(x['high']), 3), round(float(x['low']), 3),
                         round(float(x['volume']) / 100.0, 1)])
        except Exception:
            continue
    bars.sort(key=lambda b: b[0])
    if not bars:
        return ('FAIL', code, 'empty-bars')
    j = {'ts': int(time.time() * 1000), 'bars': bars, 'src': 'sina_full_20270101'}
    tmp = fp + '.tmp'
    json.dump(j, open(tmp, 'w', encoding='utf-8'), ensure_ascii=False)
    os.replace(tmp, fp)
    return ('ADD_NEW', code, 'n=%d last=%s' % (len(bars), bars[-1][0]))

def main():
    files = sorted(f for f in os.listdir(KC) if f.endswith('.json'))
    print('cache files:', len(files), flush=True)
    # 新代码没有历史缓存：新浪 datalen=1970 全量拉取，不能只取 130 根。
    pool = json.load(open(PF, encoding='utf-8'))
    pool_codes = {r.get('code') for recs in pool['days'].values() for r in recs}
    have_codes = {f.split('_')[0] for f in files}
    new_codes = sorted(c for c in pool_codes if c and c not in have_codes)
    for code in new_codes:
        st, fn, msg = update_new_code(code)
        print(' ', st, fn, msg, flush=True)
    files = sorted(f for f in os.listdir(KC) if f.endswith('.json'))
    only = sys.argv[1:] if len(sys.argv) > 1 else None
    if only:
        files = [f for f in files if f.split('_')[0] in only]
    stat = {}
    fails = []
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=10) as ex:
        futs = {ex.submit(update_one, f): f for f in files}
        for i, fu in enumerate(as_completed(futs), 1):
            try:
                st, fn, msg = fu.result()
            except Exception as e:
                st, fn, msg = 'EXC', futs[fu], str(e)
            stat[st] = stat.get(st, 0) + 1
            if st in ('FAIL', 'EXC', 'ERRREAD'):
                fails.append((fn, st, msg[:80]))
            if i % 300 == 0:
                print('  %d/%d %.0fs %s' % (i, len(files), time.time() - t0, stat), flush=True)
    print('DONE', stat, 'elapsed %.0fs' % (time.time() - t0), flush=True)
    print('FAILS:', fails[:30], flush=True)

if __name__ == '__main__':
    main()
