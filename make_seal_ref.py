# -*- coding: utf-8 -*-
"""make_seal_ref.py —— 从 _hist.pkl.gz 生成 seal_ref.json（sealMinute 云函数用）
ref[code] = {v5: 5日均量(股), close: 最新收盘}
由 evening job 每天跑, 产物提交回仓库, 云函数从 GitHub raw 读最新
"""
import os, json, gzip, pickle

BASE = os.path.dirname(os.path.abspath(__file__))


def main():
    with gzip.open(os.path.join(BASE, '_hist.pkl.gz'), 'rb') as f:
        K = pickle.load(f)
    ref = {}
    for c, rec in K.items():
        days = sorted(rec.keys())
        if len(days) < 5:
            continue
        last5 = days[-5:]
        v5 = sum(rec[d][4] for d in last5) / 5.0
        ref[c] = {'v5': round(v5, 1), 'close': rec[days[-1]][1]}
    out = os.path.join(BASE, 'seal_ref.json')
    json.dump(ref, open(out, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print('seal_ref.json: %d 只' % len(ref), flush=True)


if __name__ == '__main__':
    main()
