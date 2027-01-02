#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""guba_sentiment.py — 东方财富股吧多空情绪日更（GitHub Actions 版）
输入：backtest/pool_history.json 最新一个交易日的涨停池（+可选东财 getTopicZTPool 当日兜底）
爬取：guba.eastmoney.com/list,<code>.html 首页内嵌 article_list JSON（约 80 条/股）
口径：词条规则分类（看多/看空/中性），营销帖剔除；BSI=(看多-看空)/总帖（段江娇等 2017 经典口径）
输出：sentiment_guba.js → window.SENT_GUBA（页面经 jsDelivr 读取，失败回退本地）

用法：
  python3 sentiment/guba_sentiment.py [--date 2026-12-31] [--out sentiment_guba.js]
仅用标准库。
"""
import io
import json
import os
import re
import sys
import time
import urllib.request
import urllib.error

ROOT = os.environ.get('REPO_ROOT') or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
POOL_PATH = os.environ.get('POOL_PATH') or os.path.join(ROOT, 'backtest', 'pool_history.json')
UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
      'Referer': 'https://guba.eastmoney.com/'}

# ---- 情绪词表（可迭代校准；命中只计一次/帖） ----
BULL = ['看多', '看涨', '做多', '涨停', '封板', '秒板', '回封', '连板', '龙头', '主升', '起飞', '吃肉', '大肉',
        '妖股', '突破', '新高', '强势', '坚挺', '满仓', '加仓', '买入', '建仓', '抄底', '低吸', '机会', '潜力',
        '牛', '猛', '稳了', '核心', '拿住', '持有', '翻倍', '利好', '中标', '订单', '断层', '抢筹', '吸筹',
        '大涨', '冲', '强', '香', '高速', '暴走', '反包', '晋级', '新高']
BEAR = ['看空', '看跌', '做空', '跌停', '炸板', '断板', '核按钮', '割肉', '跑路', '逃', '出货', '砸盘', '崩',
        '完蛋', '废', '凉', '退市', '套牢', '亏损', '见顶', '清仓', '减仓', '卖出', '止盈', '诱多', '骗炮',
        '坑', '避雷', '谨慎', '小心', '风险', '杀跌', '跳水', '回落', '分歧', '高抛', '别追', '撤退', '暴跌',
        '大跌', '要跌', '要崩', '寄', '亏麻', '利好出尽', '兑现', '减持', '天台', '接盘']
AD = ['建议收藏', '黑马股', '金股', '重点关注', '点击', '直播', '老师', '私聊', '添加', '公众号', '实战',
      '粉丝群', '领取', '福利', '选股器', '涨停复制', '翻倍牛', '中长线布局', '布局名单', '短线牛股',
      '潜力黑马', '免费领取', '加群', '威信', 'VX:', 'vx:', '带粉', '操盘', '内幕']

BULL_RE = re.compile('|'.join(BULL))
BEAR_RE = re.compile('|'.join(BEAR))
AD_RE = re.compile('|'.join(AD))


def fetch(url, retry=3):
    last = None
    for i in range(retry):
        try:
            req = urllib.request.Request(url, headers=UA)
            return urllib.request.urlopen(req, timeout=25).read().decode('utf-8', errors='replace')
        except Exception as e:  # noqa
            last = e
            time.sleep(1.2 * (i + 1))
    raise last


def parse_list(code):
    """抓一只票的股吧首页帖子（内嵌 JSON），返回 (title, reads) 列表；空页=被限流，返回 []"""
    s = fetch('https://guba.eastmoney.com/list,%s.html' % code)
    if len(s) < 8000:      # 限流时返回极小的空壳页
        raise IOError('guba throttled (page %d bytes)' % len(s))
    m = re.search(r'var article_list=(\{.*?\});\s*(?:var |</script>)', s, re.S)
    if not m:
        m = re.search(r'var article_list=(\{.*?\})', s, re.S)
    if not m:
        return []
    try:
        j = json.loads(m.group(1))
    except Exception:
        return []
    out = []
    for r in j.get('re', []):
        t = str(r.get('post_title') or '').strip()
        c = str(r.get('post_content') or r.get('post_abstract') or '').strip()
        reads = 0
        for k in ('post_click_count', 'post_comment_count', 'post_like_count'):
            try:
                reads += int(r.get(k) or 0)
            except Exception:
                pass
        text = (t + ' ' + c[:120]).strip()
        if text:
            out.append((text, reads))
    return out


def score(texts):
    bull = bear = neut = ad = 0
    reads = 0
    for t, rd in texts:
        reads += rd
        if AD_RE.search(t):
            ad += 1
            continue
        b = len(BULL_RE.findall(t))
        s = len(BEAR_RE.findall(t))
        if b and not s:
            bull += 1
        elif s and not b:
            bear += 1
        else:
            neut += 1
    return bull, bear, neut, ad, reads


def pick_universe(date=None):
    j = json.load(io.open(POOL_PATH, encoding='utf-8'))
    days = j.get('days', {})
    ks = sorted(days.keys())
    if date:
        if date not in days:
            raise SystemExit('date %s not in pool_history' % date)
        d = date
    else:
        d = ks[-1]
    rows = days[d]
    out = []
    seen = set()
    for r in rows:
        c = str(r.get('code') or '')
        n = str(r.get('name') or '')
        if not c or c in seen:
            continue
        seen.add(c)
        out.append({'c': c, 'n': n, 'hd': r.get('high_days') or '', 'cr': r.get('change_rate')})
    return d, out


def main():
    date = None
    out_path = os.path.join(ROOT, 'sentiment_guba.js')
    argv = sys.argv[1:]
    i = 0
    while i < len(argv):
        if argv[i] == '--date':
            date = argv[i + 1]
            i += 2
        elif argv[i] == '--out':
            out_path = argv[i + 1]
            i += 2
        else:
            i += 1
    d, stocks = pick_universe(date)
    print('[universe]', d, len(stocks), 'stocks')
    results = []
    mb = ms = mn = 0
    mposts = 0
    fail = 0
    cooldowns = [0]   # 全局限流冷却次数（闭包内自增）
    def crawl(code):
        # 股吧按请求速率限流：约40次/bursts。命中限流 → 全局冷却 300s 再试，最多 3 次冷却。
        for attempt in range(4):
            try:
                return parse_list(code)
            except Exception as e:
                if cooldowns[0] >= 3 or attempt >= 3:
                    print('  [giveup]', code, str(e)[:60], flush=True)
                    return None
                cooldowns[0] += 1
                print('  [cooldown%d] %s: %s（全局歇 300s）' % (cooldowns[0], code, str(e)[:60]), flush=True)
                time.sleep(300)
        return None
    for i, st in enumerate(stocks):
        code = st['c']
        texts = crawl(code)
        if texts is None:
            fail += 1
            texts = []
        b, s, n, ad, reads = score(texts)
        total = b + s + n
        mposts += total
        mb += b
        ms += s
        mn += n
        results.append({'c': code, 'n': st['n'], 'hd': st['hd'], 'cr': st.get('cr'), 'p': total, 'b': b, 's': s, 'ad': ad,
                        'bsi': round((b - s) / total, 4) if total else None, 'rd': reads})
        if (i + 1) % 20 == 0:
            print('  ...', i + 1, '/', len(stocks), 'fail', fail)
        time.sleep(4 + (i % 5) * 0.8)   # 低速爬取，避免触发股吧限流
    # 防御：大面积失败时绝不写空快照（避免把好数据冲掉），报错退出让 Actions 显示失败
    okCnt = sum(1 for r in results if r['p'] > 0)
    if len(stocks) and okCnt < len(stocks) * 0.5:
        raise SystemExit('[ABORT] 股吧限流：仅 %d/%d 只取到帖子，不写快照（保住上一次好数据）' % (okCnt, len(stocks)))
    results.sort(key=lambda x: (-(x['p'] or 0), -(x['rd'] or 0)))
    tot = mb + ms + mn
    out = {
        'gen': time.strftime('%Y-%m-%d %H:%M', time.gmtime()),
        'date': d,
        'source': 'guba.eastmoney.com 个股吧首页约80帖/股',
        'lexicon': 'rule_v1（营销帖剔除，未做否定处理，标题+正文前120字）',
        'market': {'posts': mposts, 'bull': mb, 'bear': ms, 'neut': mn,
                   'bsi': round((mb - ms) / tot, 4) if tot else None,
                   'bsiPct': round(mb / tot * 100, 1) if tot else None,
                   'bearPct': round(ms / tot * 100, 1) if tot else None},
        'stocks': results,
    }
    js = '/* 自动生成 ' + out['gen'] + ' UTC：股吧多空情绪（涨停池 ' + d + ' ' + str(len(stocks)) + ' 只，词表规则 v1） */\n' \
         + 'window.SENT_GUBA = ' + json.dumps(out, ensure_ascii=False, separators=(',', ':')) + ';\n'
    io.open(out_path, 'w', encoding='utf-8').write(js)
    print('[done]', out_path, len(js), 'bytes; market bsi=', out['market']['bsi'], 'bullPct=', out['market']['bsiPct'])


if __name__ == '__main__':
    main()
