/* _pb_live_stats.cjs（2027-01-01）
 * 构建期把所有"实测标定/分档卖法/胜率组合"从 PB_TRADE_LOG 现场重算，写入 ../pb_live_stats.js
 * 页面直接读 window.PB_LIVE —— 数据一更新这些表就跟着变，不再写死 2026-11-08 的快照。
 * 用法：node _pb_live_stats.cjs   （replay→gen_pattern→slim→_opt_prm 之后跑）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PBF = path.join(ROOT, 'pb_trades.js');
const OUT = path.join(ROOT, 'pb_live_stats.js');

const w = {}; w.window = w;
vm.runInContext(fs.readFileSync(PBF, 'utf8'), vm.createContext(w), { filename: 'pb_trades.js' });
const D = w.PB_TRADE_LOG;
const dates = D.meta.dates || [];
const daysN = dates.length;

const COST_AMT = 20000, COMM = 0.86, STAMP = 5, MINFEE = 5;
function netRetPct(entry, exit) {
  if (!(entry > 0) || !(exit > 0)) return 0;
  const qty = COST_AMT / entry;
  const buyFee = Math.max(COST_AMT * COMM / 10000, MINFEE);
  const out = qty * exit;
  const sellFee = Math.max(out * COMM / 10000, MINFEE) + out * STAMP / 10000;
  const cost = COST_AMT + buyFee;
  return +((((out - sellFee) - cost) / cost) * 100).toFixed(2);
}

function computeTrades(id, prm) {
  const S = D.byStrategy[id];
  if (!S || !S.picks) return [];
  const byDay = {};
  S.picks.forEach((p) => { (byDay[p.d] = byDay[p.d] || []).push(p); });
  const dd = Object.keys(byDay).map(Number).sort((a, b) => a - b);
  const trades = [], lastBuy = {}, hold = prm.hold, isLu = (prm.timing === 'luClose');
  dd.forEach((d) => {
    const list = byDay[d].slice().sort((a, b) => b.r - a.r).slice(0, prm.pd);
    list.forEach((p) => {
      if (lastBuy[p.c] !== undefined && p.bi - lastBuy[p.c] < hold) return;
      if (!isLu && p.g > prm.gapCap) return;
      if (!p.p || p.p.length < 4) return;
      const entry = isLu ? (p.eo / (1 + p.g / 100)) : (prm.timing === 'close' ? p.ec : p.eo);
      if (!(entry > 0)) return;
      const stopOn = prm.stop < 50, stopPx = entry * (1 - prm.stop / 100);
      let exit, exitIdx;
      if (isLu) { exit = p.eo; exitIdx = p.bi; }
      else {
        const maxK = Math.min(hold, (p.p.length / 2) - 1);
        exit = null;
        for (let k = 0; k <= maxK; k++) {
          if (stopOn && p.p[k * 2] <= stopPx) { exit = +stopPx.toFixed(3); exitIdx = p.bi + k; break; }
        }
        if (exit === null) { exit = p.p[maxK * 2 + 1]; exitIdx = p.bi + maxK; }
      }
      lastBuy[p.c] = p.bi;
      trades.push({
        code: p.c, buyDate: dates[isLu ? p.bi : p.bi] || '', ret: netRetPct(entry, exit),
      });
    });
  });
  return trades;
}

function summary(tr) {
  const n = tr.length;
  if (!n) return { n: 0, winRate: 0, avg: 0, plRatio: 0 };
  let w = 0, s = 0, ws = 0, ls = 0;
  tr.forEach((t) => { s += t.ret; if (t.ret > 0) { w++; ws += t.ret; } else ls += t.ret; });
  const aw = w ? ws / w : 0, al = (n - w) ? ls / (n - w) : 0;
  return {
    n,
    winRate: +(w / n * 100).toFixed(1),
    avg: +(s / n).toFixed(2),
    plRatio: al < 0 ? +(aw / Math.abs(al)).toFixed(2) : (aw > 0 ? 99 : 0),
  };
}

const prmMap = D.meta.optPrm || {};
const REG = [
  ['gold_core', 'GOLD 核心（老鸭头+缩量+温和涨幅）'],
  ['3x_volume', '三倍量'],
  ['duck_head', '老鸭头'],
  ['jkb_pick', '科比·主流核心'],
  ['xinke_369', '369吃货放量突破'],
  ['rub_line', '搓揉线（洗盘）'],
  ['x3v2', '底部三倍量（v2）'],
  ['deep_v', '深V反转（369优化版）'],
  ['chaoxiao', '炒小炒差（腰斩箱体）'],
  ['chanlun', '缠论买卖点（一买/二买/三买/类一买）'],
  ['limit_up', '打板（涨停买入）'],
  ['yj_pick', '养家·只做龙头'],
  ['ql_dragon', '擒龙战法·回放分析'],
  ['ql_lianban', 'LL战法·回放分析'],
  ['ql_lbe', '主升引擎·回放分析'],
  ['ql_92zf', '九二战法·回放分析'],
];

const cutoff60 = dates[Math.max(0, dates.length - 60)] || '';
const midDate = dates[Math.floor(dates.length / 2)] || '';

const calib = [];
const exitRows = [];
const w60 = [];

REG.forEach(([id, name]) => {
  const prm = prmMap[id];
  if (!prm || !D.byStrategy[id]) return;
  const p0 = { timing: prm.timing, hold: prm.hold, stop: prm.stop, pd: prm.pd, gapCap: prm.gapCap };
  const tr = computeTrades(id, p0);
  const sm = summary(tr);
  if (!sm.n) return;
  const tr60 = tr.filter((t) => t.buyDate && t.buyDate >= cutoff60);
  const s60 = summary(tr60);
  calib.push({
    id, name, n: sm.n, winRate: sm.winRate, avg: sm.avg, plRatio: sm.plRatio,
    day: +(sm.n / Math.max(daysN, 1)).toFixed(2),
    r60: s60.n ? s60 : null,
    prm: p0,
  });

  /* 分档卖法：同一战法在 7 个持有期里现场找最优（前半选参、后半验证） */
  const HOLDS = [1, 2, 3, 5, 8, 10, 15];
  let best = null;
  HOLDS.forEach((h) => {
    if (p0.timing === 'luClose' && h !== 1) return;
    const t2 = computeTrades(id, Object.assign({}, p0, { hold: h }));
    const s2 = summary(t2);
    if (s2.n < 30) return;
    if (!best || (s2.winRate * 2 + s2.avg * 8) > (best.s.winRate * 2 + best.s.avg * 8)) {
      const a = summary(t2.filter((t) => t.buyDate && t.buyDate < midDate));
      const b = summary(t2.filter((t) => t.buyDate && t.buyDate >= midDate));
      best = { h, s: s2, a, b };
    }
  });
  if (best) {
    const ok = best.a.n >= 15 && best.b.n >= 15 && best.a.avg > 0 && best.b.avg > 0;
    exitRows.push({
      id, name, hold: best.h, winRate: best.s.winRate, avg: best.s.avg, n: best.s.n,
      a: best.a, b: best.b, ok,
    });
  }

  if (sm.winRate >= 60 && sm.n >= 30) {
    w60.push({ id, name, winRate: sm.winRate, avg: sm.avg, n: sm.n, hold: p0.hold });
  }
});

const payload = {
  at: dates[dates.length - 1] || '',
  from: dates[0] || '',
  days: dates.length,
  built: new Date().toISOString().slice(0, 10),
  optPrmAt: (D.meta && D.meta.optPrmAt) || '',
  calib, exitRows, w60,
};
const js = '/* 自动生成，勿手改：backtest/_pb_live_stats.cjs（每次回测更新后自动重算）\n' +
  ' * 形态标定 / 分档卖法 / 60%+胜率组合 的实时表，数据截至 ' + payload.at + '\n */\n' +
  'window.PB_LIVE = ' + JSON.stringify(payload) + ';\n';
fs.writeFileSync(OUT, js, 'utf8');
console.log('pb_live_stats.js 已写入：数据至 ' + payload.at + '，' + calib.length + ' 个战法，exitRows ' + exitRows.length + '，w60 ' + w60.length + '，' + (js.length / 1024).toFixed(0) + 'KB');
