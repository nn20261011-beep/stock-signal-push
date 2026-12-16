# -*- coding: utf-8 -*-
"""mode_brief.py —— 竞价时段只发模式简报（不推个股）
2026-12-15 修复: 加当日去重锁 + 标题用真实当天日期, 防止 workflow_run 每轮重复发同日旧简报
2026-12-16 修复: 发信前检测 _hist.pkl.gz 若旧于今天则用 live_fetch.py 增量刷新(约11s),
                 解决模式判定一直用 12-11 旧数据的问题
"""
import os, sys, json
from datetime import datetime, timezone, timedelta
BASE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE)
BJ = timezone(timedelta(hours=8))


def _refresh_hist_if_stale(today):
    """缓存最新日早于今天时, 用腾讯实时快照增量刷新(约11秒), 解决模式简报用旧数据"""
    import gzip, pickle, subprocess
    p = os.path.join(BASE, '_hist.pkl.gz')
    try:
        with gzip.open(p, 'rb') as f:
            K = pickle.load(f)
        latest = max(d for v in K.values() for d in v) if K else ''
    except Exception:
        latest = ''
    if latest >= today:
        return 'fresh:%s' % latest
    try:
        r = subprocess.run([sys.executable, os.path.join(BASE, 'live_fetch.py')],
                           cwd=BASE, capture_output=True, text=True, timeout=120)
        return 'refreshed:%s(rc=%d)' % (r.stdout.strip().split('\n')[-1][:60], r.returncode)
    except Exception as e:
        return 'refresh_failed:%s' % e


def main():
    import mode_predict, notify_v4
    today = datetime.now(BJ).strftime('%Y-%m-%d')
    print('缓存状态:', _refresh_hist_if_stale(today), flush=True)
    lock = os.path.join(BASE, '_push_logs', 'mode_brief_%s.lock' % today)

    # 当日去重: 发过一次就不再发(workflow_run 每3分钟会跑一轮)
    if os.path.exists(lock) and '--dry' not in sys.argv:
        print('今日模式简报已发, 跳过: %s' % lock, flush=True)
        return

    md = mode_predict.today_mode()
    if not md:
        print('模式判定失败，不发', flush=True)
        return
    r = md['raw']
    data_day = r.get('day', '')
    d = dict(day=data_day, stage=md['desc'], env=r, picks=[])
    html = notify_v4.build_brief(d, [])
    # 标题用真实当天; 数据日不等于当天则在标题标注数据日, 避免旧数据冒充今日
    subj = '【模式简报】%s %s' % (today, md['desc'])
    if data_day and data_day != today:
        subj = '【模式简报】%s %s（数据日%s）' % (today, md['desc'], data_day)
    if '--dry' in sys.argv:
        print('[DRY]', subj, flush=True)
        return
    notify_v4.send(subj, html)
    print('已发：' + subj, flush=True)
    os.makedirs(os.path.dirname(lock), exist_ok=True)
    with open(lock, 'w', encoding='utf-8') as f:
        f.write('%s | %s\n' % (datetime.now(BJ).strftime('%Y-%m-%d %H:%M:%S'), subj))
    with open(os.path.join(BASE, '_push_logs', 'send.log'), 'a', encoding='utf-8') as f:
        f.write('%s | %s | 简报 | OK\n' % (datetime.now(BJ).strftime('%Y-%m-%d %H:%M:%S'), subj))


if __name__ == '__main__':
    main()
