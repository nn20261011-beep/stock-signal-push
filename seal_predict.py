# -*- coding: utf-8 -*-
"""
seal_predict.py —— 盘中「即将封板」预警

规则（样本外 222 次验证）：
  距涨停 1.2%~2% ＋ 现价在当日均价上方 ＋ 当日量能放大(>1.5倍5日均量)
  → 封板率 18.5%（全样本基础率 3.0%，提升约 6 倍），平均提前 1.8 分钟

诚实边界：只用价+量，没用买卖盘口。18.5% 意味着每推 5 次约 1 次真封板，
         所以只作为「盯盘提示」，不是买入指令。

时间闸门：只在 9:30~14:50 运行；其余时段直接退出。
不再限制每天推送封数与每封只数——只保留「同一只票当天不重复推」。
"""
import os, sys, json, gzip, pickle, smtplib, ssl, time, base64
import urllib.request
from decimal import Decimal, ROUND_HALF_UP
from datetime import datetime, timezone, timedelta
from email.mime.text import MIMEText
from email.header import Header

BASE = os.path.dirname(os.path.abspath(__file__))
BJ = timezone(timedelta(hours=8))
LOG = os.path.join(BASE, '_push_logs')
os.makedirs(LOG, exist_ok=True)
SMTP_USER = os.environ.get('SMTP_USER', 'h1533165068@qq.com')
SMTP_PASS = os.environ.get('SMTP_PASS', 'xfboalpjikugjfgg')
MAIL_TO = os.environ.get('MAIL_TO', 'h1533165068@qq.com')
UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'}


SKIP_BD = ['板块', '首亏', '预减', '预增', '高市净率', '破发', '昨日', '热股', '最近多板',
           '微利', 'ST', '重仓', '融资融券', '转债', '增持', '回购', '举牌', '低价', '连续亏损',
           '高振幅', '高换手', '含一字', '打二板']
GEN_BD = ['沪股通', '深股通', '标准普尔', '富时罗素', 'MSCI中国', '中证500', '中盘股', '小盘股',
          '大盘股', '中盘成长', '小盘成长', '大盘成长', '题材股', '高市盈率', '破增发价股', '破净股',
          '股权激励', '基金减仓', '基金增仓', 'QFII新进', 'QFII重仓', '私募新进', '保险新进', '外资背景',
          '趋势股', '近期新高', '百日新高', '历史新高', '反转股', '价值股', '成长股',
          '消费风格', '科技风格', '央国企改革', 'AH股', 'AB股', '上证380', '深证100R', 'HS300_',
          'IPO受益', '中特估', '周期股', '百元股', '低价股', '超跌股', '股权分散',
          '业绩预降', '2026中报扭亏', '2026中报预减', '高成长股', '深成500', '标普500', '创投']

# 2026-12-22: 东财F10返回的风险/事件标签不是题材；精确匹配漏掉「即将解禁」等变体，
# 改子串包含匹配。凯撒旅业(000796)因此被误选主题材为「即将解禁」。
RISK_BD = ['疑似减持受限', '风险提示', '久不分红', '即将解禁', '限售解禁', '预约解禁',
             '减持', '解禁', '质押', '商誉', '诉讼', '问询', '监管',
             '股东户数', '增发预案', '定增预案',
             '低市净率', '高市净率', '低市盈率', '高市盈率', '低估值', '高估值', '微盘股']


def f10_concepts(code):
    """只对命中票实时拉东财 F10 概念，避免依赖 500KB 映射文件"""
    pre = 'SH' if code.startswith('6') else 'SZ'
    u = ('https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=%s%s'
         % (pre, code))
    for _ in range(2):
        try:
            j = json.loads(urllib.request.urlopen(urllib.request.Request(
                u, headers={'User-Agent': UA['User-Agent'],
                            'Referer': 'https://emweb.securities.eastmoney.com/'}), timeout=10).read())
            got = [x['BOARD_NAME'].strip() for x in j.get('ssbk', [])]
            got = [x for x in got if not any(k in x for k in SKIP_BD) and x not in GEN_BD and not any(k in x for k in RISK_BD)]
            if got:
                return got
        except Exception:
            time.sleep(0.2)
    return []


def ths_theme_heat():
    """拉同花顺当日涨停池，返回 {关键词: 今日已涨停数} 和 {code: (reason, high_days)}"""
    u = ('https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool?page=1&limit=200'
         '&field=10,9001,330323,330324,330329&filter=HS,GEM2STAR'
         '&order_field=330324&order_type=0')
    heat = {}
    info = {}
    for att in range(2):
        try:
            j = json.loads(urllib.request.urlopen(urllib.request.Request(
                u, headers={'User-Agent': UA['User-Agent'],
                            'Referer': 'https://data.10jqka.com.cn/'}), timeout=12).read().decode('utf-8', 'ignore'))
            rows = (j.get('data') or {}).get('info') or []
            for x in rows:
                c = str(x.get('code') or '').zfill(6)
                reason = x.get('reason_type') or ''
                info[c] = (reason, x.get('high_days') or '')
                for k in reason.replace('＋', '+').split('+'):
                    k = k.strip()
                    if k:
                        heat[k] = heat.get(k, 0) + 1
            if rows:
                return heat, info
        except Exception:
            time.sleep(0.5)
    return heat, info


def load_codes():
    p = os.path.join(BASE, 'universe.json')
    return sorted(json.load(open(p, encoding='utf-8'))) if os.path.exists(p) else []


def load_v5(K):
    out = {}
    for c, v in K.items():
        ds = sorted(v.keys())
        if len(ds) < 6:
            continue
        v5 = sum(v[d][4] for d in ds[-6:-1]) / 5
        out[c] = (v5, v[ds[-1]][1])     # 5日均量、最新收盘（作昨收）
    return out


def quotes(codes):
    out = {}
    for i in range(0, len(codes), 60):
        chunk = codes[i:i + 60]
        q = ','.join(('sh' if c.startswith(('6', '5')) else 'sz') + c for c in chunk)
        for _ in range(2):
            try:
                u = 'https://qt.gtimg.cn/q=' + q
                txt = urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=12)\
                    .read().decode('gbk', errors='ignore')
                for line in txt.split(';'):
                    if '=' not in line:
                        continue
                    f = line.split('=', 1)[1].strip('"').split('~')
                    if len(f) < 40 or not f[2]:
                        continue
                    try:
                        out[f[2]] = dict(name=f[1], price=float(f[3] or 0), prev=float(f[4] or 0),
                                         open=float(f[5] or 0), vol=float(f[6] or 0),
                                         high=float(f[33] or 0), low=float(f[34] or 0),
                                         amount=float(f[37] or 0))
                    except Exception:
                        pass
                break
            except Exception:
                time.sleep(0.3)
    return out


def send(subject, html):
    msg = MIMEText(html, 'html', 'utf-8')
    msg['From'] = SMTP_USER
    msg['To'] = MAIL_TO
    msg['Subject'] = Header(subject, 'utf-8')
    s = smtplib.SMTP_SSL('smtp.qq.com', 465, timeout=25, context=ssl.create_default_context())
    s.login(SMTP_USER, SMTP_PASS)
    s.sendmail(SMTP_USER, [MAIL_TO], msg.as_string())
    s.quit()


def claim_seal_lock(codes, now):
    """原子把本轮命中票写入 GitHub 去重表。
    返回 list=本轮真正抢到的 code（只发这些）；[]=冲突/均已被发出，退出；
    None=无 token 或 API 异常，降级照发全部（漏发比多发严重）。
    2026-12-31: 原版返回 bool 导致部分重叠时把别轮已推的票一起发，改为返回 fresh 列表。"""
    token = os.environ.get('GH_TOKEN')
    if not token:
        print('seal: 无 GH_TOKEN，跳过原子锁继续发信', flush=True)
        return None
    today = now.strftime('%Y%m%d')
    api = ('https://api.github.com/repos/nn20261011-beep/stock-signal-push/contents/'
           '_push_logs/seal_sent_%s.json' % today)
    hdr = {'User-Agent': 'Mozilla/5.0', 'Authorization': 'token ' + token,
           'Accept': 'application/vnd.github+json'}
    sha = None
    sent = {}
    try:
        j = json.loads(urllib.request.urlopen(urllib.request.Request(
            api + '?ref=main', headers=hdr), timeout=15).read())
        sha = j.get('sha')
        sent = json.loads(base64.b64decode(j['content']).decode('utf-8', 'ignore'))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            print('seal: 读去重表失败 %s，跳过锁继续发信' % e.code, flush=True)
            return None
    except Exception as e:
        print('seal: 读去重表异常 %s，跳过锁继续发信' % e, flush=True)
        return None
    fresh = [c for c in codes if c not in sent]
    if not fresh:
        print('seal: 本轮命中票均已在去重表，退出', flush=True)
        return []
    for c in fresh:
        sent[c] = now.strftime('%H:%M')
    payload = json.dumps({
        'message': 'seal atom lock ' + now.strftime('%Y%m%d-%H%M%S'),
        'content': base64.b64encode(json.dumps(sent, ensure_ascii=False).encode()).decode(),
        'sha': sha,
        'branch': 'main',
    }).encode()
    try:
        req = urllib.request.Request(api, data=payload,
                                     headers={**hdr, 'Content-Type': 'application/json'},
                                     method='PUT')
        urllib.request.urlopen(req, timeout=20).read()
        print('seal: 原子锁写入成功，本轮 %d 只可发' % len(fresh), flush=True)
        return fresh
    except urllib.error.HTTPError as e:
        if e.code in (409, 422):
            print('seal: 原子锁冲突 %s（另一轮已抢到），退出' % e.code, flush=True)
            return []
        print('seal: 原子锁写入失败 %s，继续发信' % e.code, flush=True)
        return None
    except Exception as e:
        print('seal: 原子锁异常 %s，继续发信' % e, flush=True)
        return None


def main():
    dry = '--dry' in sys.argv
    force = '--force' in sys.argv
    now = datetime.now(BJ)
    hm = now.hour * 100 + now.minute
    if not force:
        if not (930 <= hm <= 1450):
            print('%s 不在盘中窗口(9:30~14:50)，跳过' % now.strftime('%H:%M'), flush=True)
            return
        # 午休跳过
        if 1130 < hm < 1300:
            print('午休时段，跳过', flush=True)
            return

    with gzip.open(os.path.join(BASE, '_hist.pkl.gz'), 'rb') as f:
        K = pickle.load(f)
    ref = load_v5(K)
    codes = [c for c in load_codes() if c in ref]
    print('扫描 %d 只' % len(codes), flush=True)
    Q = quotes(codes)
    print('行情 %d 只' % len(Q), flush=True)

    # 当天已推送过的票不再推（避免同一只票 5 分钟内重复轰炸）
    sent_fp = os.path.join(LOG, 'seal_sent_%s.json' % now.strftime('%Y%m%d'))
    sent = {}
    if os.path.exists(sent_fp):
        try:
            sent = json.load(open(sent_fp, encoding='utf-8'))
        except Exception:
            sent = {}
    hits = []
    for c, v in Q.items():
        if c in sent:
            continue
        if c not in ref:
            continue
        # ST / 退市股不过滤时会推 *ST 票（11-24 推过 *ST春兴、11-25 推过 *ST启环）
        if 'ST' in v['name'] or '退' in v['name']:
            continue
        v5, last_close = ref[c]
        prev = v['prev'] if v['prev'] > 0 else last_close
        p = v['price']
        if prev <= 0 or p <= 0 or v['high'] <= 0:
            continue
        # 涨停价用 Decimal 四舍五入到分；float round(13.145,2)=13.14 会算错 1 分
        limit = float((Decimal(str(prev)) * Decimal('1.10')).quantize(
            Decimal('0.01'), rounding=ROUND_HALF_UP))
        # 只推「今日尚未触板」的票 —— 11 年回测：一次封死 +3.45%，
        # 开过板再追 -2.94%，逐年差值 2.16~20.64 点从未反转
        if v['high'] >= limit * 0.998:
            continue
        dist = (limit / p - 1) * 100
        # 分时段递进收紧（11-30 实测：13点后 47.6%、14点后 14.3%）
        _hm = now.hour * 60 + now.minute
        if _hm >= 840:            # 14:00 后
            _lo, _hi = 1.2, 1.5
        elif _hm >= 780:          # 13:00-14:00
            _lo, _hi = 1.2, 1.7
        else:                     # 上午
            _lo, _hi = 1.2, 2.0
        if not (_lo <= dist <= _hi):
            continue
        if v['amount'] <= 0 or v['vol'] <= 0:
            continue
        avg = v['amount'] * 100.0 / v['vol']      # 成交额(万)/成交量(手) → 元
        if not (p > avg):
            continue
        # 量能必须按「已过交易时间」折算：v5 是 5 日全天均量，
        # 而 v['vol'] 是盘中累计量，直接相除在早盘永远 <1（旧版因此命中恒为 0）
        hm = now.hour * 60 + now.minute
        if hm <= 570:            # 9:30 前
            elapsed = 1
        elif hm <= 690:          # 9:30~11:30
            elapsed = hm - 570
        elif hm < 780:           # 午休
            elapsed = 120
        elif hm < 900:           # 13:00~15:00
            elapsed = 120 + hm - 780
        else:                    # 收盘后（dry/force 回测）
            elapsed = 240
        # 单位统一：_hist.pkl.gz 存的是「股」(live_fetch.py:51 手×100)，
        # 实时行情 f[6] 是「手」。不换算会让量能比恒小于 0.02。
        v5_hand = v5 / 100.0
        expected = v5_hand * max(elapsed, 1) / 240.0
        vr = v['vol'] / expected if expected > 0 else 0
        if vr < 1.5:
            continue
        hits.append(dict(code=c, name=v['name'], price=p, limit=limit,
                         dist=round(dist, 2), gap=round((p / prev - 1) * 100, 2),
                         above=round(p / avg, 3), vr=round(vr, 2),
                         con='', heat=0, tag=''))
    hits.sort(key=lambda x: x['dist'])
    # 已删除 hits[:2] 与每日 3 封限制：本周实测 16 封 25 只、收盘封板率 44%，
    # 限制只会自废额度（11-25 金牛化工 10:19/10:59 被推两次）。
    print('命中 %d 只' % len(hits), flush=True)

    # 记录本次推送的票（同一只当天不重复推，唯一保留的去重）
    # 2026-12-21: 原子去重(与竞价选股同套)。并发 workflow_run 各读旧本地文件
    # 导致同票重复推送；改为 GitHub Contents API 带 SHA 写入，冲突即退出。
    if not dry and hits:
        granted = claim_seal_lock([h['code'] for h in hits], now)
        if granted == []:
            return
        if granted is not None:
            hits = [h for h in hits if h['code'] in set(granted)]
            if not hits:
                return
        # 本地文件仅作二次快速去重，权威在 GitHub 原子锁
        for h in hits:
            sent[h['code']] = now.strftime('%H:%M')
        try:
            json.dump(sent, open(sent_fp, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        except Exception:
            pass

    if not hits:
        return

    # 补题材：该股所属题材今日已涨停几只 + 题材内地位
    heat, ths_info = ths_theme_heat()
    from concurrent.futures import ThreadPoolExecutor as _TPE
    with _TPE(max_workers=5) as _ex:
        _cm = dict(zip([h['code'] for h in hits], _ex.map(f10_concepts, [h['code'] for h in hits])))
    for h in hits:
        core = _cm.get(h['code']) or []
        # 该股题材里今日已涨停最多的那个
        best_k, best_n = '', 0
        for k in core:
            n = heat.get(k, 0)
            if n == 0 and len(k) >= 2:
                # 模糊：涨停池关键词与东财概念互相包含（如「基建」↔「基建+水利」）
                n = sum(cnt for kw, cnt in heat.items() if len(kw) >= 2 and (k in kw or kw in k))
                if n:
                    best_k, best_n = k, n
                    continue
            if n > best_n:
                best_k, best_n = k, n
        h['con'] = best_k or ('/'.join(core[:2]) if core else '')
        h['heat'] = best_n
        # 地位：同题材里连板最高的排前面；用同花顺 high_days 判
        if best_k and ths_info:
            peers = [c for c, (r, hd) in ths_info.items()
                     if best_k in (r or '').replace('＋', '+').split('+')]
            def bdnum(hd):
                if not hd: return 1
                if hd == '首板': return 1
                if '板' in hd:
                    try: return int(hd.split('天')[-1].replace('板', ''))
                    except Exception: return 1
                return 1
            my_bd = bdnum(ths_info.get(h['code'], ('', ''))[1]) if h['code'] in ths_info else 1
            higher = sum(1 for c in peers if c != h['code'] and bdnum(ths_info[c][1]) > my_bd)
            h['tag'] = ('<b style="color:#c0392b">题材龙头</b>' if higher == 0
                        else '题材第%d' % (higher + 1))
    print('题材热度 %d 个关键词' % len(heat), flush=True)

    # 标题直接给关键字段：名称(代码) 现价→涨停价，收件箱不点开就能判断
    parts = ['%s(%s) %.2f→%.2f' % (h['name'], h['code'], h['price'], h['limit']) for h in hits]
    subj = '【封板%s】%s %s' % (now.strftime('%H:%M'), len(hits), ' | '.join(parts))

    # 正文只保留差异信息；固定废话（规则/样本外/盯盘提示）不再每封重复
    body = ['<div style="font-family:Microsoft YaHei,sans-serif;max-width:720px;color:#111">']
    body.append('<table style="width:100%;border-collapse:collapse;font-size:13px">')
    body.append('<tr style="background:#f9fafb"><th align=left>名称(代码)</th>'
                '<th align=right>现价</th><th align=right>涨停价</th><th align=right>距涨停</th>'
                '<th align=right>涨幅</th><th align=right>量能</th>'
                '<th align=left>题材(今日已涨停)</th><th align=left>地位</th></tr>')
    for h in hits:
        body.append('<tr><td><b>%s(%s)</b></td><td align=right>%.2f</td>'
                    '<td align=right>%.2f</td><td align=right style="color:#c00"><b>%.2f%%</b></td>'
                    '<td align=right>%+.2f%%</td><td align=right>%.1f倍</td>'
                    '<td>%s%s</td><td>%s</td></tr>' % (
                        h['name'], h['code'], h['price'], h['limit'], h['dist'], h['gap'], h['vr'],
                        h['con'] or '—', ('(%d只)' % h['heat']) if h['heat'] else '', h['tag'] or '—'))
    body.append('</table></div>')
    html = ''.join(body)

    if dry:
        print('[DRY]', subj, flush=True)
        for h in hits:
            print('  %s %s 现价%.2f 距涨停%.2f%% 量能%.1f倍 题材=%s(%d只) 地位=%s' % (
                h['code'], h['name'], h['price'], h['dist'], h['vr'],
                h['con'], h['heat'], h['tag']), flush=True)
    else:
        send(subj, html)
        print('已发：%s' % subj, flush=True)
        # 不再写 seal_count；封数限制已删除
    with open(os.path.join(LOG, 'send.log'), 'a', encoding='utf-8') as f:
        f.write('%s | %s | %d只 | %s\n' % (now.strftime('%Y-%m-%d %H:%M:%S'), subj,
                                           len(hits), 'DRY' if dry else 'OK'))


if __name__ == '__main__':
    main()
