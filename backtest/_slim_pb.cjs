/* pb_trades 瘦身：只保留最近 N 个交易日的 picks，重映射索引
 *
 * 为什么：全量 10 年扫出 124790 条 picks，文件 31.5 MB，浏览器加载会很慢。
 * 但战法实验室只需要「近期表现 + 今日选出」，2 年样本足够统计。
 *
 * 索引说明（来自 playbook.computeTrades）：
 *   p.d  = 信号日在 meta.dates 的下标
 *   p.bi = 买入日下标（= 信号日 + 1），也用于持仓期去重
 * 所以截断 dates 时，d 和 bi 都要同步减去 offset。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FILE = path.join(__dirname, '..', 'pb_trades.js');
const KEEP_DAYS = parseInt(process.argv[2] || '490', 10);   // 约 2 年

const w = {};
w.window = w;
vm.runInContext(fs.readFileSync(FILE, 'utf8'), vm.createContext(w), { filename: 'p.js' });
const D = w.PB_TRADE_LOG;
const dates = D.meta.dates;
const before = fs.statSync(FILE).size;

if (dates.length <= KEEP_DAYS) {
  console.log('当前 ' + dates.length + ' 天 ≤ 目标 ' + KEEP_DAYS + '，无需瘦身');
  process.exit(0);
}

const offset = dates.length - KEEP_DAYS;
const newDates = dates.slice(offset);
console.log('原 ' + dates.length + ' 天 → 新 ' + newDates.length + ' 天（offset ' + offset + '）');
console.log('日期范围: ' + newDates[0] + ' ~ ' + newDates[newDates.length - 1]);

let kept = 0, dropped = 0;
Object.keys(D.byStrategy).forEach((k) => {
  const S = D.byStrategy[k];
  const picks = (S.picks || []).filter((p) => p.d >= offset);
  dropped += ((S.picks || []).length - picks.length);
  kept += picks.length;
  picks.forEach((p) => {
    p.d -= offset;
    if (typeof p.bi === 'number') p.bi -= offset;
  });
  S.picks = picks;
});

D.meta.dates = newDates;
D.meta.trimmed = { keepDays: KEEP_DAYS, from: dates[0], to: newDates[0], at: '2026-11-08' };

const js = '/* 自动生成，勿手改：backtest/replay_live.cjs + gen_pattern_picks.cjs\n' +
  ' * 2026-11-08 瘦身：只保留最近 ' + KEEP_DAYS + ' 个交易日的 picks（原 ' + dates.length + ' 天）\n' +
  ' */\n' +
  'window.PB_TRADE_LOG = ' + JSON.stringify(D) + ';\n';

fs.writeFileSync(FILE, js, 'utf8');
const after = fs.statSync(FILE).size;

console.log('picks 保留 ' + kept + ' 条，丢弃 ' + dropped + ' 条');
console.log('文件 ' + (before / 1048576).toFixed(2) + ' MB → ' + (after / 1048576).toFixed(2) + ' MB');
