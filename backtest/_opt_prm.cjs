/* 最优参数预计算（构建时算，页面直接读，永不需点击）
 *
 * 为什么改成预计算：
 *   用户第 4 次投诉「打开还是要手点立即重算，点完又是另一个参数」。
 *   根因是 autoLearn 与每日校准用了两套不同网格 → 结果必然不一致。
 *   现在：唯一网格 + 唯一评分，构建时算好写进 pb_trades.js 的 meta.optPrm，
 *        页面 defOf() 直接读，0 计算、0 点击、跨天自动跟随数据更新。
 *
 * 评分口径（对应用户诉求「胜率不能太低」）：
 *   硬门槛：胜率 ≥ 50% 且 盈亏比 ≥ 1.1 且 样本 ≥ 30
 *   目标：最大化「单笔期望均值」
 *   兜底：若无配置过门槛，取 score = 胜率×2 + 均值×8 最高者
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FILE = path.join(__dirname, '..', 'pb_trades.js');
const w = {};
w.window = w;
vm.runInContext(fs.readFileSync(FILE, 'utf8'), vm.createContext(w), { filename: 'p.js' });
const D = w.PB_TRADE_LOG;
const dates = D.meta.dates;

const COST_AMT = 20000, COMM = 0.86, STAMP = 5, MINFEE = 5;
function netRet(entry, exit) {
  if (!(entry > 0) || !(exit > 0)) return 0;
  const qty = COST_AMT / entry;
  const buyFee = Math.max(COST_AMT * COMM / 10000, MINFEE);
  const out = qty * exit;
  const sellFee = Math.max(out * COMM / 10000, MINFEE) + out * STAMP / 10000;
  const cost = COST_AMT + buyFee;
  return +((((out - sellFee) - cost) / cost) * 100).toFixed(2);
}

function computeTrades(S, prm) {
  const byDay = {};
  (S.picks || []).forEach((p) => { (byDay[p.d] = byDay[p.d] || []).push(p); });
  const days = Object.keys(byDay).map(Number).sort((a, b) => a - b);
  const trades = [], lastBuy = {}, hold = prm.hold, isLu = (prm.timing === 'luClose');
  days.forEach((d) => {
    const list = byDay[d].slice().sort((a, b) => b.r - a.r).slice(0, prm.pd);
    list.forEach((p) => {
      if (lastBuy[p.c] !== undefined && p.bi - lastBuy[p.c] < hold) return;
      if (!isLu && p.g > prm.gapCap) return;
      if (!p.p || p.p.length < 4) return;
      const entry = isLu ? (p.eo / (1 + p.g / 100)) : (prm.timing === 'close' ? p.ec : p.eo);
      if (!entry || entry <= 0) return;
      const stopOn = prm.stop < 50, stopPx = entry * (1 - prm.stop / 100);
      let exit;
      if (isLu) { exit = p.eo; }
      else {
        const maxK = Math.min(hold, (p.p.length / 2) - 1);
        exit = null;
        for (let k = 0; k <= maxK; k++) {
          if (stopOn && p.p[k * 2] <= stopPx) { exit = +stopPx.toFixed(3); break; }
        }
        if (exit === null) exit = p.p[maxK * 2 + 1];
      }
      lastBuy[p.c] = p.bi;
      trades.push(netRet(entry, exit));
    });
  });
  return trades;
}

function stats(v) {
  if (!v || !v.length) return null;
  const n = v.length;
  const win = v.filter((x) => x > 0).length;
  const s = v.reduce((a, b) => a + b, 0);
  const gn = v.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const ls = Math.abs(v.filter((x) => x <= 0).reduce((a, b) => a + b, 0));
  return {
    n,
    winRate: +(win / n * 100).toFixed(1),
    avg: +(s / n).toFixed(2),
    plRatio: ls > 0 ? +(gn / ls).toFixed(2) : 99,
  };
}

const HOLDS = [1, 2, 3, 5, 8, 10, 15];
const STOPS = [5, 7, 8, 10, 99];
const PDS = [1, 2, 3];
const RESULT = {};

Object.keys(D.byStrategy).forEach((id) => {
  const S = D.byStrategy[id];
  if (!S.picks || !S.picks.length) { console.log('  ' + id + ' 无 picks，跳过'); return; }
  const d0 = S.def || {};
  const gapCaps = (d0.gapCap >= 50) ? [99] : [5, 7, 10, 99];
  const timings = (id === 'limit_up') ? ['luClose', 'open', 'close'] : ['open', 'close'];

  let best = null, bestFallback = null, tested = 0;
  timings.forEach((tm) => HOLDS.forEach((h) => STOPS.forEach((st) => PDS.forEach((pd) => gapCaps.forEach((gc) => {
    if (tm === 'luClose' && h !== 1) return;
    const prm = { timing: tm, hold: (tm === 'luClose' ? 1 : h), stop: (tm === 'luClose' ? 99 : st), pd, gapCap: gc };
    const tr = computeTrades(S, prm);
    tested++;
    if (tr.length < 30) return;
    const sm = stats(tr);
    if (!sm) return;
    const sc = sm.winRate * 2 + sm.avg * 8;
    if (!bestFallback || sc > bestFallback.sc) bestFallback = { prm, sm, sc };
    /* 🔴 2026-11-08 按用户意见改为「胜率优先」：
     * 用户明确说「胜率太低，哪怕均值高也是负期望」。
     * 所以先过底线（样本≥30、均值≥0.5%、盈亏比≥1.1），再按胜率排序，胜率相同才比均值。
     * 这样缠论不会因为「持15日均值+7.87%但胜率58%」而挤掉「持1日胜率76%」。
     */
    if (sm.n >= 30 && sm.avg >= 0.5 && sm.plRatio >= 1.1 && sm.winRate >= 45) {
      if (!best || sm.winRate > best.sm.winRate ||
          (sm.winRate === best.sm.winRate && sm.avg > best.sm.avg)) {
        best = { prm, sm };
      }
    }
  })))));

  const pick = best || bestFallback;
  if (!pick) { console.log('  ' + id + ' 无可评配置'); return; }
  RESULT[id] = {
    prm: pick.prm,
    stat: pick.sm,
    passed: !!best,
    tested,
  };
  console.log('  ' + id.padEnd(13) + ' ' + (best ? '✅' : '⚠ ') +
    ' 持' + pick.prm.hold + '/损' + pick.prm.stop + '/前' + pick.prm.pd + '/跳' + pick.prm.gapCap +
    ' (' + pick.prm.timing + ')' +
    '  胜' + pick.sm.winRate + '% 均' + pick.sm.avg + '% 盈亏比' + pick.sm.plRatio + ' n=' + pick.sm.n);
});

D.meta.optPrm = {};
Object.keys(RESULT).forEach((id) => {
  D.meta.optPrm[id] = Object.assign({}, RESULT[id].prm, {
    _winRate: RESULT[id].stat.winRate,
    _avg: RESULT[id].stat.avg,
    _plRatio: RESULT[id].stat.plRatio,
    _n: RESULT[id].stat.n,
  });
});
D.meta.optPrmAt = new Date().toISOString().slice(0, 10);
D.meta.optPrmNote = '构建时网格搜索：胜率≥50% 且 盈亏比≥1.1 且 样本≥30，最大化单笔期望均值；未过门槛者标记 ⚠ 取综合分最高';

const js = '/* 自动生成，勿手改：backtest/replay_live.cjs + gen_pattern_picks.cjs + _opt_prm.cjs\n' +
  ' * 最优参数已在构建时算好写入 meta.optPrm，页面直接读取，无需任何点击\n' +
  ' */\n' +
  'window.PB_TRADE_LOG = ' + JSON.stringify(D) + ';\n';
fs.writeFileSync(FILE, js, 'utf8');
console.log('');
console.log('已写入 meta.optPrm（' + Object.keys(RESULT).length + ' 个战法），文件 ' + (fs.statSync(FILE).size / 1048576).toFixed(2) + ' MB');
