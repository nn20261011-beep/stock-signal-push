# -*- coding: utf-8 -*-
"""
auction_pick.py —— 集合竞价选股（独立邮件，9:25 紧随竞价梯队发出）

规则（用户 2026-12-03 定稿）：
  竞价涨幅 >= 5%  +  竞价量比(今日竞价量/昨日竞价量) >= 1.5
  附列：竞价量比(今日/前5日均值)
        同题材平均高开 / 同题材高开≥5%只数 / 同题材昨日涨停家数
  一字板照列并标注「买不到」；0 只也发「今日无」

数据源：复用 auction_alert.py 的函数，口径与竞价梯队一致
  AA.fetch_quotes()         腾讯实时快照（9:25 后 open 即竞价成交价）
  AA.minute_auction_vols()  腾讯分时，取每日第一根 bar 的量 = 竞价量
  AA.core_concepts()        东财 F10 核心概念
  AA.ths_prev_strength()    同花顺昨日涨停池
  AA.send()                 QQ 邮箱 SMTP
"""
import os
import sys
import json
import base64
import urllib.request
import urllib.error
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta

import auction_alert as AA

BJ = timezone(timedelta(hours=8))
BASE = os.path.dirname(os.path.abspath(__file__))
GAP_MIN = 5.0
VR_MIN = 1.5


def log(*a, **kw):
    print(*a, flush=True)


def load_universe():
    p = os.path.join(BASE, 'universe.json')
    if os.path.exists(p):
        try:
            cs = json.load(open(p, encoding='utf-8'))
            out = sorted(set(str(c) for c in cs
                             if str(c).startswith(('60', '00')) and not str(c).startswith('688')))
            if out:
                return out
        except Exception:
            pass
    K = AA.load_hist()
    return sorted(set(c for c in K
                      if c.startswith(('60', '00')) and not c.startswith('688')))


def build_html(picks, n_codes, ts):
    out = ['<div style="font-family:Microsoft YaHei,sans-serif;max-width:1100px;color:#111">']
    out.append('<h3 style="margin:0 0 4px">🎯 竞价选股 · %d 只</h3>' % len(picks))
    out.append('<div style="color:#9ca3af;font-size:12px;margin-bottom:10px">'
               '%s　扫描 %d 只　规则：竞价涨幅≥%.0f%% + 竞价量比(对昨)≥%.1f</div>'
               % (ts, n_codes, GAP_MIN, VR_MIN))
    if not picks:
        out.append('<p style="font-size:13px;color:#6b7280;margin:0">今日无票满足条件。</p>')
    else:
        heads = ['#', '股票', '竞价涨幅', '量比(昨)', '量比(5日)', '开盘', '涨停价',
                 '状态', '主题材', '题材昨停', '题材均高开', '题材高开数']
        out.append('<table style="border-collapse:collapse;width:100%;font-size:12px">'
                   '<tr style="background:#f3f4f6">')
        for h in heads:
            out.append('<th style="padding:6px 8px;border:1px solid #e5e7eb;white-space:nowrap">%s</th>' % h)
        out.append('</tr>')
        for i, r in enumerate(picks, 1):
            state = ('<b style="color:#c0392b">一字·买不到</b>' if r['yizi']
                     else '<span style="color:#b45309">高开待封</span>')
            out.append('<tr>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:center;color:#9ca3af">%d</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb"><b>%s</b> '
                       '<span style="color:#9ca3af;font-size:11px">%s</span></td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right;color:#c0392b"><b>%+.2f%%</b></td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right">%.2f</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right">%s</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right">%.2f</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right">%.2f</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb">%s</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb">%s</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right">%d</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right">%+.2f%%</td>'
                       '<td style="padding:5px 8px;border:1px solid #e5e7eb;text-align:right">%d</td>'
                       '</tr>' % (
                           i, r['name'], r['code'], r['gap'], r['vr_prev'],
                           ('%.2f' % r['vr5']) if r['vr5'] is not None else '—',
                           r['open'], r['limit'], state, r['theme'] or '—',
                           r['theme_zt'], r['theme_avg'], r['theme_hi']))
        out.append('</table>')
    out.append('<div style="color:#9ca3af;font-size:11px;margin-top:12px;line-height:1.7">'
               '口径：竞价涨幅 = 今开/昨收−1；竞价量 = 开盘前集合竞价成交量（腾讯分时首根 bar）。'
               '<br>量比(昨) = 今日竞价量/昨日竞价量；量比(5日) = 今日竞价量/前5日竞价量均值。'
               '<br>一字板已列出但开盘即涨停买不到；0 只也会发信。'
               '</div></div>')
    return ''.join(out)


def claim_pick_lock():
    """竞价选股独立原子锁(GitHub Contents API, 与 auction_alert 分开文件)"""
    token = os.environ.get('GH_TOKEN')
    if not token:
        print('无 GH_TOKEN，跳过锁检查直接发信', flush=True)
        return True
    today = datetime.now(BJ).strftime('%Y%m%d')
    api = ('https://api.github.com/repos/nn20261011-beep/stock-signal-push/contents/'
           '_push_logs/auction_pick_lock.txt')
    hdr = {'User-Agent': 'Mozilla/5.0', 'Authorization': 'token ' + token,
           'Accept': 'application/vnd.github+json'}
    sha = None
    try:
        j = json.loads(urllib.request.urlopen(urllib.request.Request(
            api + '?ref=main', headers=hdr), timeout=15).read())
        sha = j.get('sha')
        old = base64.b64decode(j['content']).decode('utf-8', 'ignore')
        if today in old:
            print('竞价选股：今日已发，退出', flush=True)
            return False
    except urllib.error.HTTPError as e:
        if e.code != 404:
            print('读锁失败 %s，跳过锁检查继续发信' % e.code, flush=True)
            return True
    except Exception as e:
        print('读锁异常 %s，跳过锁检查继续发信' % e, flush=True)
        return True
    payload = json.dumps({
        'message': 'auction pick lock ' + today,
        'content': base64.b64encode((today + ' ' + datetime.now(BJ).strftime('%H:%M:%S') + '\n').encode()).decode(),
        'sha': sha,
        'branch': 'main',
    }).encode()
    try:
        req = urllib.request.Request(api, data=payload, headers={**hdr, 'Content-Type': 'application/json'}, method='PUT')
        urllib.request.urlopen(req, timeout=20).read()
        print('竞价选股：抢锁成功，发信', flush=True)
        return True
    except urllib.error.HTTPError as e:
        if e.code in (409, 422):
            print('竞价选股：抢锁失败 %s（另一 job 已抢到），退出' % e.code, flush=True)
            return False
        print('竞价选股：抢锁失败 %s，继续发信' % e.code, flush=True)
        return True
    except Exception as e:
        print('竞价选股：抢锁异常 %s，继续发信' % e, flush=True)
        return True


def main():
    dry = '--dry' in sys.argv
    force = '--force' in sys.argv
    if not force:
        AA.wait_until('092505')

    codes = load_universe()
    log('候选 %d 只' % len(codes), flush=True)
    Q = AA.fetch_quotes(codes)
    log('竞价快照 %d 只' % len(Q), flush=True)

    cand = {}
    for c, q in Q.items():
        pc = float(q.get('prev') or 0)
        op = float(q.get('open') or 0)
        if pc <= 0 or op <= 0:
            continue
        # 2026-12-23: 与 seal_predict.py 同口径, ST/退市股不进竞价选股
        if 'ST' in q['name'] or '退' in q['name']:
            continue
        gap = (op / pc - 1) * 100
        if gap >= GAP_MIN:
            cand[c] = dict(code=c, name=q['name'], prev=pc, open=op,
                           gap=round(gap, 2), limit=AA.zt_price(pc),
                           vol=float(q.get('vol') or 0))
    log('竞价涨幅>=%.0f%% : %d 只' % (GAP_MIN, len(cand)), flush=True)

    now = datetime.now(BJ)
    if not cand:
        subj = '【竞价选股 %s】0 只 · 今日无' % now.strftime('%H:%M')
        html = build_html([], len(codes), now.strftime('%Y-%m-%d %H:%M:%S'))
        if dry:
            log('[DRY]', subj, flush=True)
        elif claim_pick_lock():
            AA.send(subj, html)
            log('已发', subj, flush=True)
        return

    pick_codes = list(cand.keys())
    with ThreadPoolExecutor(max_workers=10) as ex:
        vols = dict(zip(pick_codes, ex.map(AA.minute_auction_vols, pick_codes)))
    # 日期完全从腾讯分时数据自身取，不依赖 _hist.pkl.gz 是否更新到最新
    all_days = sorted({d for vv in vols.values() for d in vv})
    if not all_days:
        log('[WARN] 分时数据无日期，竞价量比全部缺失', flush=True)
        today_key, prev_keys = '', []
    else:
        today_key = all_days[-1]
        prev_keys = all_days[-6:-1]
    log('竞价量取到 %d/%d；今日key=%s 前5key=%s'
        % (sum(1 for v in vols.values() if v), len(vols), today_key, prev_keys), flush=True)

    for c, r in cand.items():
        vv = vols.get(c) or {}
        at = vv.get(today_key) or r['vol']
        ap = vv.get(prev_keys[-1]) if prev_keys else None
        pv = [vv[d] for d in prev_keys if d in vv]
        a5 = sum(pv) / len(pv) if pv else None
        r['vr_prev'] = round(at / ap, 2) if (at and ap and ap > 0) else None
        r['vr5'] = round(at / a5, 2) if (at and a5 and a5 > 0) else None
        r['yizi'] = abs(r['open'] - r['limit']) < 0.005

    picks = [r for r in cand.values() if r['vr_prev'] is not None and r['vr_prev'] >= VR_MIN]
    log('竞价量比>=%.1f : %d 只' % (VR_MIN, len(picks)), flush=True)

    if picks:
        pcodes = [r['code'] for r in picks]
        with ThreadPoolExecutor(max_workers=8) as ex:
            cons = dict(zip(pcodes, ex.map(AA.core_concepts, pcodes)))
    else:
        cons = {}

    cnt_all = Counter()
    sum_gap = defaultdict(float)
    cnt_hi = Counter()
    for c, r in cand.items():
        for k in set(cons.get(c) or []):
            cnt_all[k] += 1
            sum_gap[k] += r['gap']
            if r['gap'] >= GAP_MIN:
                cnt_hi[k] += 1

    yday_str = prev_keys[-1] if prev_keys else None
    if yday_str and len(yday_str) == 8:
        yday_str = '%s-%s-%s' % (yday_str[:4], yday_str[4:6], yday_str[6:])
    zt_prev = AA.ths_prev_strength(yday_str)
    cnt_zt = Counter()
    for c in (zt_prev or {}):
        for k in set(cons.get(c) or []):
            cnt_zt[k] += 1

    for r in picks:
        cs = cons.get(r['code']) or []
        best = max(cs, key=lambda k: (cnt_zt.get(k, 0), cnt_all.get(k, 0))) if cs else ''
        r['theme'] = best
        r['theme_zt'] = cnt_zt.get(best, 0)
        r['theme_avg'] = round(sum_gap.get(best, 0) / max(cnt_all.get(best, 1), 1), 2)
        r['theme_hi'] = cnt_hi.get(best, 0)

    picks.sort(key=lambda r: (-r['vr_prev'], -r['gap']))
    subj = '【竞价选股 %s】%d 只 · 高开≥%.0f%% + 量比≥%.1f' % (
        now.strftime('%H:%M'), len(picks), GAP_MIN, VR_MIN)
    html = build_html(picks, len(codes), now.strftime('%Y-%m-%d %H:%M:%S'))
    if dry:
        log('[DRY]', subj, flush=True)
        for r in picks[:20]:
            log('  %s(%s) 高开%+.2f 量比%.2f/%.2f 题材%s 昨停%d 一字%s'
                % (r['name'], r['code'], r['gap'], r['vr_prev'],
                   r['vr5'] if r['vr5'] is not None else -1,
                   r['theme'], r['theme_zt'], r['yizi']), flush=True)
    else:
        # 2026-12-16 改为 GitHub API 原子锁(原本地文件锁多轮并发有竞态, 仍发2封)
        if claim_pick_lock():
            AA.send(subj, html)
            log('已发', subj, flush=True)


if __name__ == '__main__':
    main()
