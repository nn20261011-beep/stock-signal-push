# -*- coding: utf-8 -*-
"""
auction_alert.py —— 集合竞价梯队 + 竞价选股（9:26 一封邮件）

去重：workflow 已改单 cron 点（北京6:00），从根上无并发；
     claim_send_lock() 仅当「锁文件已有今日记录」或「PUT 409/422 冲突」才退出，
     无 token / 读锁失败 / 抢锁异常 均照发（漏发比多发严重）。

口径：
  「梯队」= 真实连续涨停天数（_hist 逐日算）
  「ths天数板」= 同花顺原始「10天8板」，不等于连板，两列必须一起看

时间：cron 北京 6:00 单点，自旋到 9:25:05，9:26 前发出。timeout 240 分钟。
"""
import os, sys, json, gzip, pickle, smtplib, ssl, time, urllib.request, base64
from decimal import Decimal, ROUND_HALF_UP
from datetime import datetime, timezone, timedelta
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from email.mime.text import MIMEText
from email.header import Header

BASE = os.path.dirname(os.path.abspath(__file__))
BJ = timezone(timedelta(hours=8))
LOG = os.path.join(BASE, '_push_logs')
os.makedirs(LOG, exist_ok=True)
UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'}
UA_EM = {**UA, 'Referer': 'https://emweb.securities.eastmoney.com/'}
SMTP_USER = os.environ.get('SMTP_USER', 'h1533165068@qq.com')
SMTP_PASS = os.environ.get('SMTP_PASS', 'xfboalpjikugjfgg')
MAIL_TO = os.environ.get('MAIL_TO', 'h1533165068@qq.com')

SKIP = ['板块', '首亏', '预减', '预增', '高市净率', '破发', '昨日', '热股', '最近多板',
        '微利', 'ST', '重仓', '融资融券', '转债', '增持', '回购', '举牌', '低价', '连续亏损',
        '高振幅', '高换手', '含一字', '打二板']
GENERIC = ['沪股通', '深股通', '标准普尔', '富时罗素', 'MSCI中国', '中证500', '中盘股', '小盘股',
           '大盘股', '中盘成长', '小盘成长', '大盘成长', '题材股', '高市盈率', '破增发价股', '破净股',
           '股权激励', '基金减仓', '基金增仓', 'QFII新进', 'QFII重仓', '私募新进', '保险新进', '外资背景',
           '趋势股', '近期新高', '百日新高', '历史新高', '反转股', '价值股', '成长股',
           '消费风格', '科技风格', '央国企改革', 'AH股', 'AB股', '上证380', '深证100R', 'HS300_',
           'IPO受益', '中特估', '周期股', '百元股', '低价股', '超跌股', '股权分散',
           '业绩预降', '2026中报扭亏', '2026中报预减', '高成长股', '深成500', '标普500', '创投',
           # 2026-12-21: 东财F10返回的风险标签不是题材, 混进题材池后因出现频次高被选为"主题材"(18只里11只中标)
           '疑似减持受限', '风险提示', '久不分红', '减持', '解禁', '质押', '商誉', '诉讼', '问询', '监管']

# 2026-12-22: 东财F10返回的风险/事件标签不是题材；精确匹配漏掉「即将解禁」等变体，
# 改子串包含匹配。凯撒旅业(000796)因此被误选主题材为「即将解禁」。
RISK_TAGS = ['疑似减持受限', '风险提示', '久不分红', '即将解禁', '限售解禁', '预约解禁',
             '减持', '解禁', '质押', '商誉', '诉讼', '问询', '监管',
             '股东户数', '增发预案', '定增预案',
             '低市净率', '高市净率', '低市盈率', '高市盈率', '低估值', '高估值', '微盘股']


def zt_price(pc):
    return float((Decimal(str(pc)) * Decimal('1.10')).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))


def load_hist():
    with gzip.open(os.path.join(BASE, '_hist.pkl.gz'), 'rb') as f:
        return pickle.load(f)


def yesterday_limit_up(K):
    days = sorted({d for v in K.values() for d in v})
    if not days:
        return None, []
    y = days[-1]
    out = []
    for c, v in K.items():
        if not c.startswith(('60', '00')) or c.startswith('688'):
            continue
        if y not in v:
            continue
        ds = sorted(v)
        i = ds.index(y)
        if i < 1:
            continue
        pc = v[y][1]
        if abs(pc - zt_price(v[ds[i - 1]][1])) > 0.005:
            continue
        bd = 0
        for j in range(i, max(i - 15, -1), -1):
            if j < 1:
                break
            if abs(v[ds[j]][1] - zt_price(v[ds[j - 1]][1])) < 0.005:
                bd += 1
            else:
                break
        seq = []
        for d in days[-5:]:
            if d not in v:
                seq.append(None)
                continue
            dss = sorted(v)
            k = dss.index(d)
            if k < 1:
                seq.append(None)
                continue
            p0 = v[dss[k - 1]][1]
            o, cl, hi, lo = v[d][0], v[d][1], v[d][2], v[d][3]
            if p0 <= 0 or o <= 0:
                seq.append(None)
                continue
            z = zt_price(p0)
            seq.append(dict(day=d, gapo=round((o / p0 - 1) * 100, 2),
                            oneword=(abs(o - z) < 0.005 and hi == lo == cl)))
        out.append(dict(code=c, prev_close=pc, bd=bd, seq5=seq))
    return y, out


def fetch_quotes(codes):
    out = {}
    for i in range(0, len(codes), 60):
        chunk = codes[i:i + 60]
        q = ','.join(('sh' if c.startswith('6') else 'sz') + c for c in chunk)
        for _ in range(3):
            try:
                txt = urllib.request.urlopen(urllib.request.Request(
                    'https://qt.gtimg.cn/q=' + q, headers=UA), timeout=12).read().decode('gbk', 'ignore')
                for ln in txt.split(';'):
                    if '~' not in ln:
                        continue
                    f = ln.split('=', 1)[1].strip('"').split('~')
                    if len(f) < 40 or not f[2]:
                        continue
                    try:
                        out[f[2]] = dict(name=f[1], open=float(f[5] or 0),
                                         vol=float(f[6] or 0), prev=float(f[4] or 0))
                    except Exception:
                        pass
                break
            except Exception:
                time.sleep(0.4)
    return out


def core_concepts(code):
    pre = 'SH' if code.startswith('6') else 'SZ'
    u = 'https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=%s%s' % (pre, code)
    for _ in range(2):
        try:
            j = json.loads(urllib.request.urlopen(
                urllib.request.Request(u, headers=UA_EM), timeout=12).read())
            names = [x['BOARD_NAME'] for x in j.get('ssbk', [])]
            got = [x for x in names if not any(k in x for k in SKIP) and x not in GENERIC and not any(k in x for k in RISK_TAGS)]
            if got:
                return got
        except Exception:
            pass
        time.sleep(0.3)
    secid = ('1.' if code.startswith('6') else '0.') + code
    u2 = ('https://push2.eastmoney.com/api/qt/slist/get?spt=3&fltt=1&invt=2'
          '&fields=f12,f13,f14&secid=%s&pn=1&np=1&pz=40' % secid)
    try:
        j = json.loads(urllib.request.urlopen(
            urllib.request.Request(u2, headers=UA_EM), timeout=10).read())
        names = [x['f14'] for x in ((j.get('data') or {}).get('diff') or []) if isinstance(x, dict)]
        return [x for x in names if not any(k in x for k in SKIP) and x not in GENERIC and not any(k in x for k in RISK_TAGS)]
    except Exception:
        return []


def minute_auction_vols(code):
    sec = ('sh' if code.startswith('6') else 'sz') + code
    u = 'https://web.ifzq.gtimg.cn/appstock/app/day/query?code=' + sec
    for att in range(4):
        try:
            j = json.loads(urllib.request.urlopen(
                urllib.request.Request(u, headers=UA), timeout=15).read().decode('utf-8', 'ignore'))
            out = {}
            for k, v in (j.get('data') or {}).items():
                for blk in (v.get('data') or []):
                    d = blk.get('date')
                    if d and blk['data']:
                        out[d] = float(blk['data'][0].split()[2])
            if out:
                return out
        except Exception:
            pass
        time.sleep(0.6 * (att + 1))
    return {}


def ths_prev_strength(yday):
    dt = (yday or '').replace('-', '')
    if not dt:
        return {}
    F = ('199112,10,9001,330323,330324,330325,9002,330329,133971,133970,'
         '1968584,3475914,9003,9004')
    out = {}
    for page in range(1, 5):
        u = ('https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool?page=%d&limit=200'
             '&field=' % page + F + '&filter=HS,GEM2STAR&order_field=330324&order_type=0&date=' + dt)
        rows = []
        for att in range(2):
            try:
                j = json.loads(urllib.request.urlopen(urllib.request.Request(
                    u, headers={'User-Agent': UA['User-Agent'],
                                'Referer': 'https://data.10jqka.com.cn/'}), timeout=12).read().decode('utf-8', 'ignore'))
                rows = (j.get('data') or {}).get('info') or []
                break
            except Exception:
                time.sleep(0.4)
        if not rows:
            break
        for x in rows:
            c = str(x.get('code') or '').zfill(6)
            oa, cv = x.get('order_amount'), x.get('currency_value')
            ts = x.get('first_limit_up_time')
            hhmm = ''
            if ts:
                try:
                    hhmm = datetime.fromtimestamp(int(ts), BJ).strftime('%H:%M')
                except Exception:
                    hhmm = ''
            fcr = (oa / cv * 100) if (oa and cv) else None
            out[c] = (round(fcr, 2) if fcr is not None else None, hhmm,
                      int(x.get('open_num') or 0), str(x.get('high_days') or ''))
        if len(rows) < 200:
            break
        time.sleep(0.12)
    return out


def strength_tag(fcr, hhmm, opens, *args):
    if fcr is None:
        return ''
    m = 999
    if hhmm and ':' in hhmm:
        h, mi = hhmm.split(':')
        m = int(h) * 60 + int(mi)
    if fcr >= 2 and m < 600 and opens == 0:
        return '<b style="color:#c0392b">强封</b>'
    if fcr >= 1 and m < 630:
        return '中强'
    return ''


def fetch_indexes():
    out = []
    for q, kmap in [('sh000001,sz399001,sz399006',
                     {'000001': '上证', '399001': '深证成指', '399006': '创业板指'}),
                    ('hkHSI', {'HSI': '恒生'}),
                    ('usDJI,usIXIC', {'.DJI': '道琼斯', '.IXIC': '纳斯达克'})]:
        try:
            s = urllib.request.urlopen(urllib.request.Request(
                'https://qt.gtimg.cn/q=' + q, headers=UA), timeout=15).read().decode('gbk', 'ignore')
            for ln in s.split(';'):
                if '~' not in ln:
                    continue
                f = ln.split('=', 1)[1].strip('"\n').split('~')
                if len(f) > 32 and f[2] in kmap:
                    out.append((kmap[f[2]], f[3], f[32]))
        except Exception as e:
            print('指数失败', q, e, flush=True)
    try:
        s = urllib.request.urlopen(urllib.request.Request(
            'https://hq.sinajs.cn/list=b_NKY,b_KOSPI',
            headers={**UA, 'Referer': 'https://finance.sina.com.cn'}), timeout=15).read().decode('gbk', 'ignore')
        for ln in s.split('\n'):
            if '=' not in ln:
                continue
            key = ln.split('=')[0].replace('var hq_str_', '')
            v = ln.split('=', 1)[1].strip('";').split(',')
            if len(v) >= 4:
                out.append(('日经225' if key == 'b_NKY' else '韩国KOSPI', v[1], v[3]))
    except Exception as e:
        print('外围失败', e, flush=True)
    order = ['上证', '深证成指', '创业板指', '恒生', '日经225', '韩国KOSPI', '道琼斯', '纳斯达克']
    out.sort(key=lambda x: order.index(x[0]) if x[0] in order else 99)
    return out


def build(rows, idx, strength=None):
    cnt = Counter(r['bd'] for r in rows)
    parts = ['%s%d' % ('首板' if b == 1 else '%d板' % b, cnt[b]) for b in sorted(cnt, reverse=True)]
    subj = '【竞价梯队 09:26】' + ' '.join(parts)

    body = ['<div style="font-family:Microsoft YaHei,sans-serif;max-width:1600px;color:#111">']
    body.append('<table style="border-collapse:collapse;font-size:13px;margin-bottom:16px;min-width:360px">'
                '<tr style="background:#f3f4f6"><th align=left style="padding:6px 14px">指数</th>'
                '<th align=right style="padding:6px 14px">点位</th>'
                '<th align=right style="padding:6px 14px">涨跌</th></tr>')
    for nm, px, chg in idx:
        try:
            c = float(chg)
        except Exception:
            c = 0.0
        color = '#c0392b' if c > 0 else ('#1e8449' if c < 0 else '#333')
        body.append('<tr><td style="padding:6px 14px;border-top:1px solid #eef0f2">%s</td>'
                    '<td align=right style="padding:6px 14px;border-top:1px solid #eef0f2">%s</td>'
                    '<td align=right style="padding:6px 14px;border-top:1px solid #eef0f2;color:%s">%+.2f%%</td></tr>'
                    % (nm, px, color, c))
    body.append('</table>')

    heads = ['梯队', 'ths天数板', '名称(代码)', '昨收', '今开', '竞价涨幅', '距板档数', '量比昨日', '量比5日',
             '近5日开盘涨幅', '一字', '题材', '题材涨停', '题材内排名', '地位']
    body.append('<table style="border-collapse:collapse;font-size:11.5px">')
    body.append('<tr style="background:#f3f4f6">' + ''.join(
        '<th align=%s style="padding:6px 8px;white-space:nowrap">%s</th>'
        % ('left' if h in ('梯队', '名称(代码)', '题材', '近5日开盘涨幅', '地位', 'ths天数板') else 'right', h) for h in heads) + '</tr>')
    last = None
    for r in rows:
        if last is not None and r['bd'] != last:
            body.append('<tr><td colspan=15 style="border-top:2px solid #d1d5db;padding:0"></td></tr>')
        last = r['bd']
        g = r['gapo']
        color = '#c0392b' if g > 0 else ('#1e8449' if g < 0 else '#333')
        seq = r.get('seq5') or []
        seq_txt = '/'.join(('%+.1f' % s['gapo']) if s else '—' for s in seq)
        n_one = sum(1 for s in seq if s and s['oneword'])
        con_txt = '/'.join(r.get('concepts', [])[:6]) or '—'
        body.append('<tr>'
                    '<td style="padding:5px 8px;border-top:1px solid #eef0f2">%s</td>'
                    '<td style="padding:5px 8px;border-top:1px solid #eef0f2;color:#6b7280">%s</td>'
                    '<td style="padding:5px 8px;border-top:1px solid #eef0f2"><b>%s(%s)</b></td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%.2f</td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%.2f</td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2;color:%s"><b>%+.2f%%</b></td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%d</td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%s</td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%s</td>'
                    '<td style="padding:5px 8px;border-top:1px solid #eef0f2;color:#6b7280">%s</td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%s</td>'
                    '<td style="padding:5px 8px;border-top:1px solid #eef0f2">%s</td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%d</td>'
                    '<td align=right style="padding:5px 8px;border-top:1px solid #eef0f2">%s</td>'
                    '<td style="padding:5px 8px;border-top:1px solid #eef0f2">%s</td></tr>' % (
                        '首板' if r['bd'] == 1 else '%d板' % r['bd'],
                        (strength[r['code']][3] if (r['code'] in strength and len(strength[r['code']]) > 3 and strength[r['code']][3]) else '—'),
                        r['name'], r['code'],
                        r['prev_close'], r['open'], color, g,
                        max(0, round((r['limit'] - r['open']) / 0.01)),
                        ('%.2f' % r['vr_prev']) if r.get('vr_prev') is not None else '—',
                        ('%.2f' % r['vr_5']) if r.get('vr_5') is not None else '—',
                        seq_txt, ('%d' % n_one) if n_one else '—',
                        con_txt, r['con_zt_n'], r['con_rank'], r.get('rank_tag', '—')))
    body.append('</table>')

    strength = strength or {}
    picks = [r for r in rows if r['gapo'] >= 5.0 and r['bd'] >= 2]
    picks.sort(key=lambda x: (-(1 if abs(x['open'] - x['limit']) < 0.005 else 0), -x['gapo']))
    body.append(f'<h3 style="font-size:14px;margin:18px 0 7px">竞价选股 · {len(picks)} 只 '
                '<span style="font-weight:400;font-size:11.5px;color:#6b7280">'
                '规则：竞价涨幅≥5% + 昨日连板≥2；全历史 693 笔，封板 55.6%、摸板 85.4%</span></h3>')
    if not picks:
        body.append('<p style="font-size:12px;color:#6b7280;margin:0">今日无票满足条件。</p>')
    else:
        body.append('<table style="border-collapse:collapse;font-size:12px">'
                    '<tr style="background:#fef3c7"><th align=left style="padding:6px 9px">名称(代码)</th>'
                    '<th align=right style="padding:6px 9px">昨连板</th>'
                    '<th align=right style="padding:6px 9px">竞价涨幅</th>'
                    '<th align=right style="padding:6px 9px">距板档数</th>'
                    '<th align=right style="padding:6px 9px">开盘</th>'
                    '<th align=right style="padding:6px 9px">涨停价</th>'
                    '<th align=left style="padding:6px 9px">状态</th>'
                    '<th align=left style="padding:6px 9px">题材</th>'
                    '<th align=right style="padding:6px 9px">昨封成比</th>'
                    '<th align=right style="padding:6px 9px">昨首封</th>'
                    '<th align=left style="padding:6px 9px">强度</th></tr>')
        for r in picks:
            is_limit = abs(r['open'] - r['limit']) < 0.005
            state = ('<b style="color:#c0392b">开盘涨停</b>（可能一字，需排队）' if is_limit
                     else '<span style="color:#b45309">高开待封</span>')
            body.append('<tr><td style="padding:5px 9px;border-top:1px solid #eef0f2"><b>%s(%s)</b></td>'
                        '<td align=right style="padding:5px 9px;border-top:1px solid #eef0f2">%d板</td>'
                        '<td align=right style="padding:5px 9px;border-top:1px solid #eef0f2;color:#c0392b"><b>%+.2f%%</b></td>'
                        '<td align=right style="padding:5px 9px;border-top:1px solid #eef0f2"><b>%d</b> 档</td>'
                        '<td align=right style="padding:5px 9px;border-top:1px solid #eef0f2">%.2f</td>'
                        '<td align=right style="padding:5px 9px;border-top:1px solid #eef0f2">%.2f</td>'
                        '<td style="padding:5px 9px;border-top:1px solid #eef0f2">%s</td>'
                        '<td style="padding:5px 9px;border-top:1px solid #eef0f2">%s</td>'
                        '<td align=right style="padding:5px 9px;border-top:1px solid #eef0f2">%s</td>'
                        '<td align=right style="padding:5px 9px;border-top:1px solid #eef0f2">%s</td>'
                        '<td style="padding:5px 9px;border-top:1px solid #eef0f2">%s</td></tr>' % (
                            r['name'], r['code'], r['bd'], r['gapo'],
                            max(0, round((r['limit'] - r['open']) / 0.01)),
                            r['open'], r['limit'], state,
                            '/'.join(r.get('concepts', [])[:3]) or '—',
                            ('%.1f%%' % strength[r['code']][0]) if (r['code'] in strength and strength[r['code']][0] is not None) else '—',
                            (strength[r['code']][1] or '—') if r['code'] in strength else '—',
                            strength_tag(*strength[r['code']]) if r['code'] in strength else ''))
        body.append('</table>')
    body.append('</div>')
    return subj, ''.join(body)


def send(subject, html):
    msg = MIMEText(html, 'html', 'utf-8')
    msg['From'], msg['To'] = SMTP_USER, MAIL_TO
    msg['Subject'] = Header(subject, 'utf-8')
    s = smtplib.SMTP_SSL('smtp.qq.com', 465, timeout=25, context=ssl.create_default_context())
    s.login(SMTP_USER, SMTP_PASS)
    s.sendmail(SMTP_USER, [MAIL_TO], msg.as_string())
    s.quit()


def wait_until(hhmmss):
    while True:
        if datetime.now(BJ).strftime('%H%M%S') >= hhmmss:
            return
        time.sleep(5)


def claim_send_lock():
    """原子抢锁。只有「锁已有今日记录」或「PUT 409/422」才返回 False。
    无 token / 读锁失败 / 抢锁异常 一律返回 True 照发（漏发比多发严重，单 cron 点无并发风险）。"""
    token = os.environ.get('GH_TOKEN')
    if not token:
        print('无 GH_TOKEN，跳过锁检查，直接发信', flush=True)
        return True
    today = datetime.now(BJ).strftime('%Y%m%d')
    api = ('https://api.github.com/repos/nn20261011-beep/stock-signal-push/contents/'
           '_push_logs/auction_alert_lock.txt')
    hdr = {'User-Agent': UA['User-Agent'], 'Authorization': 'token ' + token,
           'Accept': 'application/vnd.github+json'}
    sha = None
    try:
        j = json.loads(urllib.request.urlopen(urllib.request.Request(
            api + '?ref=main', headers=hdr), timeout=15).read())
        sha = j.get('sha')
        old = base64.b64decode(j['content']).decode('utf-8', 'ignore')
        if today in old:
            print('锁文件已有今日记录，退出', flush=True)
            return False
    except urllib.error.HTTPError as e:
        if e.code != 404:
            print('读锁失败 %s，跳过锁检查继续发信' % e.code, flush=True)
            return True
    except Exception as e:
        print('读锁异常 %s，跳过锁检查继续发信' % e, flush=True)
        return True

    payload = json.dumps({
        'message': 'auction lock ' + today,
        'content': base64.b64encode((today + ' ' + datetime.now(BJ).strftime('%H:%M:%S') + '\n').encode()).decode(),
        'sha': sha,
        'branch': 'main',
    }).encode()
    try:
        req = urllib.request.Request(api, data=payload, headers={**hdr, 'Content-Type': 'application/json'},
                                     method='PUT')
        urllib.request.urlopen(req, timeout=20).read()
        print('抢锁成功，发信', flush=True)
        return True
    except urllib.error.HTTPError as e:
        if e.code in (409, 422):
            print('抢锁失败 %s（另一 job 已抢到），退出' % e.code, flush=True)
            return False
        print('抢锁失败 %s，继续发信' % e.code, flush=True)
        return True
    except Exception as e:
        print('抢锁异常 %s，继续发信' % e, flush=True)
        return True


def main():
    dry = '--dry' in sys.argv
    force = '--force' in sys.argv
    if not force:
        if datetime.now(BJ).strftime('%H%M') > '0930':
            print('已过竞价窗口，退出', flush=True)
            return
        wait_until('092505')
        if not claim_send_lock():
            print('未抢到今日发送锁，退出', flush=True)
            return

    K = load_hist()
    yday, rows = yesterday_limit_up(K)
    print('昨日(%s)涨停 %d 只' % (yday, len(rows)), flush=True)
    if not rows:
        return

    codes = [r['code'] for r in rows]
    Q = fetch_quotes(codes)
    print('实时行情 %d 只' % len(Q), flush=True)

    with ThreadPoolExecutor(max_workers=8) as ex:
        cons = dict(zip(codes, ex.map(core_concepts, codes)))
        vols = dict(zip(codes, ex.map(minute_auction_vols, codes)))
    print('概念 %d / 分时 %d' % (sum(1 for v in cons.values() if v),
                              sum(1 for v in vols.values() if v)), flush=True)

    days_all = sorted({d for v in K.values() for d in v})
    today_key = days_all[-1].replace('-', '')
    prev_keys = [d.replace('-', '') for d in days_all[-6:-1]]

    out = []
    for r in rows:
        c = r['code']
        q = Q.get(c)
        if not q or q['open'] <= 0 or r['prev_close'] <= 0:
            continue
        # 2026-12-23: 与 seal_predict.py 同口径, ST/退市股不进竞价梯队与题材池
        if 'ST' in q['name'] or '退' in q['name']:
            continue
        vv = vols.get(c) or {}
        auc_today = vv.get(today_key)
        src = 'minute'
        if auc_today is None:
            auc_today = q['vol']
            src = 'f6'
        auc_yday = vv.get(prev_keys[-1]) if prev_keys else None
        pv = [vv[d] for d in prev_keys if d in vv]
        auc5 = sum(pv) / len(pv) if pv else None
        out.append(dict(
            code=c, name=q['name'], prev_close=r['prev_close'], open=q['open'],
            limit=zt_price(r['prev_close']),
            gapo=round((q['open'] / r['prev_close'] - 1) * 100, 2), bd=r['bd'],
            seq5=r.get('seq5') or [], concepts=cons.get(c) or [],
            auc_src=src, auc_today=auc_today,
            vr_prev=round(auc_today / auc_yday, 2) if (auc_today and auc_yday) else None,
            vr_5=round(auc_today / auc5, 2) if (auc_today and auc5) else None))
    if not out:
        print('无可用数据', flush=True)
        return

    for r in out:
        cnt = Counter()
        for x in out:
            for c in set(r['concepts']) & set(x['concepts']):
                cnt[c] += 1
        if cnt:
            r['main_con'], r['con_zt_n'] = cnt.most_common(1)[0]
        else:
            r['main_con'] = r['concepts'][0] if r['concepts'] else '—'
            r['con_zt_n'] = 0
    by = defaultdict(list)
    for r in out:
        by[r['main_con']].append(r)
    for con, lst in by.items():
        lst.sort(key=lambda x: (-x['bd'], -x['gapo']))
        n = len(lst)
        for i, r in enumerate(lst, 1):
            r['con_rank'] = '%d/%d' % (i, n)
            if i == 1:
                r['rank_tag'] = '<b style="color:#c0392b">龙头</b>'
            elif i <= max(2, n // 3):
                r['rank_tag'] = '前排'
            elif i > n * 2 // 3:
                r['rank_tag'] = '<span style="color:#1e8449">后排</span>'
            else:
                r['rank_tag'] = '中位'

    out.sort(key=lambda r: (-r['bd'], -r['gapo']))
    idx = fetch_indexes()
    strength = ths_prev_strength(yday)
    print('昨日封单强度 %d 只' % len(strength), flush=True)
    subj, html = build(out, idx, strength)
    print('标题:', subj, flush=True)
    print('竞价量来源分布:', Counter(r['auc_src'] for r in out), flush=True)

    if dry:
        print('[DRY]', subj, flush=True)
    else:
        send(subj, html)
        print('已发', subj, flush=True)
    with open(os.path.join(LOG, 'send.log'), 'a', encoding='utf-8') as f:
        f.write('%s | %s | %d只 | %s\n' % (datetime.now(BJ).strftime('%Y-%m-%d %H:%M:%S'),
                                           subj, len(out), 'DRY' if dry else 'OK'))


if __name__ == '__main__':
    main()
