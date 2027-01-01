/* P1-real 步骤3：真实历史池 + 实盘评分 → 回测候选池（输出 pb_trades.js，schema 同 run_pool.cjs）
 *
 * 与 run_pool.cjs（玩具代理规则）的根本区别：
 *   候选不是"K线形态代理"选出来的，而是「同花顺真实历史涨停池」喂「逐行移植的实盘评分」选出来的。
 * 前向模拟完全复用 P0 已修引擎逻辑（归一化 / T+1开盘买 / 持仓≤15 / 止损 / 一字剔除 / 除权过滤），
 * 只换"选谁"，不改"怎么模拟"。
 *
 * 用法：node replay_live.cjs
 * 输出：../pb_trades.js（window.PB_TRADE_LOG）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const S = require('./score_live.cjs');

const KCACHE = path.join(__dirname, 'kline_cache');
const POOLF = path.join(__dirname, 'pool_history.json');
const OUTF = path.join(__dirname, '..', 'pb_trades.js');

const MAXHOLD = 15;
const TOPN = { ql_dragon: 13, ql_lianban: 8, ql_lbe: 8, ql_92zf: 8 }; // 擒龙=leaders5+relay8

function isMain(code) { return /^((600|601|603|605)|(000|001|002|003))/.test(code); }
function limitPct(code) { return isMain(code) ? 0.10 : 0.20; }
function luPrice(pc, code) { return Math.round(pc * (1 + limitPct(code)) * 100) / 100; }
function isExDiv(bars, j) { if (j < 1) return false; const pc = bars[j - 1][2]; if (!(pc > 0)) return false; return Math.abs(bars[j][2] / pc - 1) > 0.115; }
function nextIsOneWord(bars, i, code) { const lu = luPrice(bars[i][2], code); const j = i + 1; if (j >= bars.length) return false; return bars[j][1] >= lu - 0.01 && bars[j][3] >= lu - 0.01 && bars[j][2] >= lu - 0.01; }

/* ---------- 载入 kline_cache（含 P0-1 归一化） ---------- */
const kline = {};              // code -> bars
const dateSet = new Set();
let normFixed = 0;
for (const f of fs.readdirSync(KCACHE).filter(x => /_\d+\.json$/.test(x))) {
  const code = f.split('_')[0];
  try {
    const j = JSON.parse(fs.readFileSync(path.join(KCACHE, f), 'utf8'));
    if (!j || !Array.isArray(j.bars) || j.bars.length < 60) continue;
    for (const bar of j.bars) {
      if (!Array.isArray(bar) || bar.length < 6) continue;
      const a = +bar[3], b = +bar[4];
      if (a > b) { bar[3] = b; bar[4] = a; normFixed++; }
      dateSet.add(bar[0]);
    }
    kline[code] = j.bars;
  } catch (e) {}
}
const dates = [...dateSet].sort();
const dateIdx = {}; dates.forEach((d, i) => dateIdx[d] = i);
let DIDX = dateIdx;   // 实际使用的日期索引（合并模式下会切到旧文件的 dates 数组，避免索引错位）
console.log('[载k线] ' + Object.keys(kline).length + ' 只 / ' + dates.length + ' 天；P0-1 high-low 归一化修正 ' + normFixed + ' 根');

/* ---------- 每日上下文 ---------- */
function buildContext(items) {
  const industryZtbCount = {};
  items.forEach(s => { if (s.industry) industryZtbCount[s.industry] = (industryZtbCount[s.industry] || 0) + 1; });
  const topIndustries = Object.entries(industryZtbCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(x => x[0]);
  const industryLeaderCode = {};
  Object.keys(industryZtbCount).forEach(ind => {
    const ls = items.filter(s => s.industry === ind && s.firstSeal)
      .sort((a, b) => S.sealMinutes(a.firstSeal) - S.sealMinutes(b.firstSeal));
    if (ls.length) industryLeaderCode[ind] = ls[0].code;
  });
  const sentiment = S.getDragonSentiment(items);
  const sentimentLBE = S.getSentimentLBE(items);
  const sectorArr = S.buildSectorStats(items);
  return { industryZtbCount, topIndustries, industryLeaderCode, sentiment, sentimentLBE, sectorArr };
}

/* ---------- LL 快照（对齐 lianban.js:96-140，K线版） ---------- */
function buildSnapshotLL(item, bars, di) {
  if (!bars) return null;
  const i = bars.findIndex(b => b[0] === di.dateStr);
  if (i < 1 || i >= bars.length) return null;
  const last = bars[i], prev = bars[i - 1];
  const open = +last[1], close = +last[2], low = +last[3], high = +last[4], volume = +last[5] || 0;
  const prevClose = +prev[2], prevVolume = +prev[5] || 0;
  const hist = bars.slice(Math.max(0, i - 60), i + 1).map(r => +r[5] || 0);
  const limitUp = Math.round(prevClose * 1.10 * 100) / 100;   // lianban 源码固定 1.10
  const vratio = prevVolume > 0 ? Math.round((volume / prevVolume) * 100) / 100 : 0;
  let isVolMaxFlag = false;
  if (hist.length) { const recent = hist.slice(-S.P.volume_lookback); isVolMaxFlag = volume >= Math.max.apply(null, recent); }
  return {
    code: item.code, name: item.name,
    open, high, low, close, prev_close: prevClose, volume, prev_volume: prevVolume,
    amount: item.turnover,
    turnover_rate: item.turnoverRate,
    limit_up: limitUp,
    consecutive_days: item.boards,
    open_count: item.zbc,
    industry: item.industry,
    volume_ratio: vratio,
    no_kline: false,
    is_volume_max: isVolMaxFlag,
    hist_volume_series: hist,
    first_seal_time: item.firstSeal, last_seal_time: item.lastSeal,
  };
}
function layer1(snaps) { return snaps.filter(s => s.consecutive_days >= S.P.min_consecutive_days && Math.abs(s.close - s.limit_up) <= 0.01); }
function layer2(snaps) { return snaps.filter(s => s.no_kline || (s.is_volume_max && s.volume_ratio >= S.P.volume_ratio_threshold)); }
function layer3(snaps) {
  const maxOpen = S.P.max_open_count, res = [];
  for (const s of snaps) {
    if (s.open_count > maxOpen) continue;
    const touched = Math.abs(s.high - s.limit_up) <= 0.01;
    const closed = Math.abs(s.close - s.limit_up) <= 0.01;
    const opened = s.low < s.limit_up - 0.01;
    if (touched && closed && opened) { if (s.open_count == null) s.open_count = 1; res.push(s); }
  }
  return res;
}

/* ---------- 前向路径（复用 P0 已修逻辑） ---------- */
function forwardPath(bars, i, code) {
  if (i + 1 >= bars.length) return null;
  const p = [];
  for (let k = 0; k <= MAXHOLD; k++) {
    const j = i + 1 + k;
    if (j >= bars.length) break;
    if (isExDiv(bars, j)) return null;          // P0-5
    p.push(+bars[j][3].toFixed(3), +bars[j][2].toFixed(3));  // [LOW, CLOSE]
  }
  if (p.length < 4) return null;
  return p;
}

/* ---------- 主流程 ---------- */
const pool = JSON.parse(fs.readFileSync(POOLF, 'utf8'));
/* 真实跌停/炸板：全市场真实日线自算（见 calc_market_stats.cjs），与同花顺涨停池交叉校验
   平均绝对差 1.63 家/245 天。口径：dtX/zbX = 非 ST（与同花顺池 filter 一致）；dt/zb = 含 ST。 */
const MKT = fs.existsSync(path.join(__dirname, 'market_daily.json'))
  ? JSON.parse(fs.readFileSync(path.join(__dirname, 'market_daily.json'), 'utf8'))
  : { days: {} };
const poolDays = Object.keys(pool.days).sort();
const byStrategy = {
  ql_dragon: { title: '擒龙战法·龙头（实盘9维）', rule: '同花顺真实涨停池 → app.js scoreDragon 9维评分 → leaders(≥4板&分≥55)top5 + relay(2-3板&分≥45)top8', def: { timing: 'open', hold: 5, stop: 7, pd: 3, gapCap: 7 }, picks: [] },
  ql_lianban: { title: 'LL战法（实盘五维）', rule: '真实池 → lianban 四层硬筛+五维 compositeScore → top8', def: { timing: 'open', hold: 5, stop: 7, pd: 3, gapCap: 7 }, picks: [] },
  ql_lbe: { title: '主升引擎（实盘9维+8类过滤）', rule: '真实池 → lbe preFilter8类 + lbe scoreDragon9维 → top8', def: { timing: 'open', hold: 5, stop: 7, pd: 3, gapCap: 7 }, picks: [] },
  ql_92zf: { title: '九二战法（情绪周期择时）', rule: '真实池 → 擒龙评分list → 九二情绪周期+龙头/补涨/首板潮 → top8', def: { timing: 'open', hold: 5, stop: 7, pd: 3, gapCap: 7 }, picks: [] },
};

let statTotal = 0, statNoKline = 0, statOneWord = 0, statExDiv = 0, statDays = 0;
let statDtDays = 0;                 // 命中真实跌停/炸板数据的天数
const statZfPeriod = {};            // 九二情绪周期分布（用真实跌停家数判定）
const seenPerDay = { ql_dragon: {}, ql_lianban: {}, ql_lbe: {}, ql_92zf: {} };

let statSigOneWord = 0;    // 2026-11-08：信号日当天就是一字板（打板根本买不进）
function pushPick(sid, item, barIdx, bars, code, di, rankScore) {
  if (nextIsOneWord(bars, barIdx, code)) { statOneWord++; return; }   // P0-4
  /* 🔴 2026-11-08 新增：打板是「封板价买入」，信号日当天若是一字板 → 全天无成交、根本买不到
   * 用户实测质问：一字板你怎么可能以涨停价买到？
   * 只对 limit_up 生效（形态类次日开盘买，不受信号日一字影响）
   */
  if (sid === 'limit_up' && /一字/.test(String(item.ztType || ''))) { statSigOneWord++; return; }
  const p = forwardPath(bars, barIdx, code);
  if (!p) { statExDiv++; return; }
  const j = barIdx + 1;
  if (j >= bars.length) return;
  const key = code + '|' + di.dateStr;
  if (seenPerDay[sid][key]) return;
  seenPerDay[sid][key] = 1;
  const c = bars[barIdx][2];
  const t1Gap = c > 0 ? (bars[j][1] - c) / c * 100 : 0;   // P0-2：T+1 高开
  byStrategy[sid].picks.push({
    c: code, n: item.name, d: DIDX[di.dateStr], bi: DIDX[bars[j][0]],
    eo: +bars[j][1].toFixed(3), ec: +bars[j][2].toFixed(3),
    g: +t1Gap.toFixed(2), b: item.boards, r: +Number(rankScore).toFixed(3), p,
    zt: item.ztType || '',
  });
}

for (const d of poolDays) {
  const recs = pool.days[d] || [];
  if (!recs.length) continue;
  const items = recs.map(S.mapThsRecord);
  statDays++;
  const ctx = buildContext(items);
  const di = { dateStr: d };

  // --- 擒龙 ---
  const qlScored = items.map(s => ({
    s, score: S.scoreDragonQL(s, ctx.topIndustries, ctx.industryZtbCount, ctx.sentiment, ctx.industryLeaderCode[s.industry] === s.code),
  })).sort((a, b) => b.score - a.score);
  const leaders = qlScored.filter(x => x.s.boards >= 4 && x.score >= 55).slice(0, 5);
  const relay = qlScored.filter(x => x.s.boards >= 2 && x.s.boards <= 3 && x.score >= 45).slice(0, 8);
  for (const x of [...leaders, ...relay]) {
    statTotal++;
    const bars = kline[x.s.code];
    if (!bars) { statNoKline++; continue; }
    const bi = bars.findIndex(b => b[0] === d);
    if (bi < 1) { statNoKline++; continue; }
    pushPick('ql_dragon', x.s, bi, bars, x.s.code, di, x.score);
  }

  // --- 主升引擎 ---
  const lbePass = items.filter(S.preFilterLBE);
  const lbeScored = lbePass.map(s => ({
    s, score: S.scoreDragonLBE(s, ctx.topIndustries, ctx.industryZtbCount, ctx.sentimentLBE, ctx.industryLeaderCode[s.industry] === s.code),
  })).sort((a, b) => b.score - a.score).slice(0, TOPN.ql_lbe);
  for (const x of lbeScored) {
    statTotal++;
    const bars = kline[x.s.code];
    if (!bars) { statNoKline++; continue; }
    const bi = bars.findIndex(b => b[0] === d);
    if (bi < 1) { statNoKline++; continue; }
    pushPick('ql_lbe', x.s, bi, bars, x.s.code, di, x.score);
  }

  // --- LL ---
  const pre = items.filter(s => s.boards >= S.P.min_consecutive_days);
  const snaps = pre.map(s => buildSnapshotLL(s, kline[s.code], di)).filter(Boolean);
  let pool2 = layer1(snaps); pool2 = layer2(pool2); pool2 = layer3(pool2);
  pool2.forEach(s => S.applySectorScore(s, ctx.sectorArr));
  const llScored = pool2.map(s => ({ s, score: S.compositeScoreLL(s), code: s.code, name: s.name, industry: s.industry, boards: s.consecutive_days }))
    .sort((a, b) => b.score - a.score).slice(0, TOPN.ql_lianban);
  for (const x of llScored) {
    statTotal++;
    const bars = kline[x.code];
    if (!bars) { statNoKline++; continue; }
    const bi = bars.findIndex(b => b[0] === d);
    if (bi < 1) { statNoKline++; continue; }
    pushPick('ql_lianban', { code: x.code, name: x.name, boards: x.boards }, bi, bars, x.code, di, x.score);
  }

  // --- 九二（叠在擒龙评分 list 之上） ---
  const zfList = qlScored.map(x => x.s);
  const zf = S.zfSelect(zfList);
  // 真实跌停家数（非ST口径，与同花顺涨停池同口径）：来自全市场真实日线自算的 market_daily.json
  const mdDay = MKT.days[d] || null;
  const dtReal = mdDay ? mdDay.dtX : 0;
  const zbReal = mdDay ? mdDay.zbX : 0;
  const zfPeriod = S.zfEmotionPeriod(items.length, dtReal, zfList.reduce((m, z) => Math.max(m, z.boards || 0), 0));
  statZfPeriod[zfPeriod.period] = (statZfPeriod[zfPeriod.period] || 0) + 1;
  if (mdDay) statDtDays++;
  const zfPicks = [...zf.leaders.slice(0, 3), ...zf.relays.slice(0, 3), ...zf.firstBoards.slice(0, 2)].slice(0, TOPN.ql_92zf);
  for (const s of zfPicks) {
    statTotal++;
    const bars = kline[s.code];
    if (!bars) { statNoKline++; continue; }
    const bi = bars.findIndex(b => b[0] === d);
    if (bi < 1) { statNoKline++; continue; }
    pushPick('ql_92zf', s, bi, bars, s.code, di, 0);
  }
}

/* ---------- 合并：保留旧文件的其它策略（避免站点卡片变空）+ 复用旧 dates 数组防索引错位 ---------- */
let DATES = dates;
const BAK = path.join(__dirname, '..', 'pb_trades.js.bak-20261006-pre-live');
if (fs.existsSync(BAK)) {
  try {
    const b = fs.readFileSync(BAK, 'utf8');
    const old = JSON.parse(b.slice(b.indexOf('window.PB_TRADE_LOG =') + 'window.PB_TRADE_LOG ='.length).replace(/;\s*$/, ''));
    if (old.meta && Array.isArray(old.meta.dates) && old.meta.dates.length) {
      // 2026-10-13 修复：原来直接复用旧 dates 数组，导致「本次新增的交易日」（如 10/09、10/12）
      // 在 DIDX 里查不到索引 → 新候选的 d/bi 变 undefined 被 JSON 丢掉 → 前端永远看不到 10 月信号。
      // 改为：旧 dates ∪ 本次 K 线覆盖的全部交易日（去重排序）。
      DATES = Array.from(new Set([].concat(old.meta.dates, Object.keys(dateIdx)))).sort();
      const m = {}; DATES.forEach((d, i) => m[d] = i); DIDX = m;
      // 2026-10-14 修：数组一变长，被继承的旧 picks 的 d/bi 仍是**旧数组的下标**，
      // 直接沿用就会整体错位（实测错位约 8 个月：真实 2026-09 显示成 2026-01）。
      // 必须按「旧下标 → 旧日期 → 新下标」重映射。
      const oldDates = old.meta.dates;
      let kept = 0, remapped = 0;
      for (const k of Object.keys(old.byStrategy)) {
        if (byStrategy[k]) continue;
        const st = old.byStrategy[k];
        (st.picks || []).forEach(p => {
          if (typeof p.d === 'number' && oldDates[p.d] != null) { p.d = DIDX[oldDates[p.d]]; remapped++; }
          if (typeof p.bi === 'number' && oldDates[p.bi] != null) p.bi = DIDX[oldDates[p.bi]];
        });
        byStrategy[k] = st; kept++;
      }
      console.log('[合并] dates 并集 ' + DATES.length + ' 天（旧 ' + oldDates.length + '）；保留旧策略 ' + kept +
                  ' 个，重映射旧索引 ' + remapped + ' 条；仅覆盖 4 个战法');
    }
  } catch (e) { console.log('[合并] 读旧文件失败，按新数组输出: ' + e.message); }
}

const allCodes = new Set();
Object.values(byStrategy).forEach(v => v.picks.forEach(p => allCodes.add(p.c)));
const meta = {
  framework: '真实历史涨停池(同花顺) + 实盘评分逐行移植 → 每日取前N → 持仓期不重复开仓 → 高开>上限放弃 → T+1开盘买 → 触止损或持满卖出',
  dates: DATES, maxHold: MAXHOLD, symbols: allCodes.size,
  engine: 'P1-real (replay_live.cjs)',
  dataSource: '同花顺 dataapi limit_up_pool（可回溯 2025-09-25），真实字段 ztType/封板时间/换手率/流通市值/题材/连板高度',
  poolDays: statDays, poolRecords: Object.values(pool.days).reduce((a, b) => a + b.length, 0),
  coverage: '前向模拟仅覆盖 kline_cache 内股票（' + Object.keys(kline).length + ' 只）；不在缓存内的候选无法模拟，已如实剔除',
  fixed: 'P1-real + P0-20261006: 统一LOW/HIGH布局 / g=T+1高开 / T+1一字剔除 / 除权过滤 / 九二滚动阈值',
  notes: 'fund(主力净流入)未取→因子5中性；题材口径为同花顺 reason_type 主标签（异于东财 hybk 行业）',
  dtFixed: '跌停/炸板已真实化：由全市场 5205 只真实日线自算（新浪不复权+理论涨跌停价精确匹配+除权过滤），'
    + '与同花顺真实涨停池交叉校验 245 天平均绝对差 1.63 家、最大 7 家。九二情绪周期 dt 用非ST口径 dtX（与池同口径）。',
  marketDaily: {
    days: Object.keys(MKT.days).length,
    hitDays: statDtDays,
    src: '新浪 getKLineData 全市场日线自算（含ST/非ST双口径）',
    zfPeriodDist: statZfPeriod,
  },
};
const js = '/* 逐战法候选池+前向路径（P1-real：真实历史池+实盘评分移植，自动生成勿手改） */\nwindow.PB_TRADE_LOG = ' + JSON.stringify({ meta, byStrategy }) + ';\n';
fs.writeFileSync(OUTF, js, 'utf8');

console.log('\n=== P1-real 回测生成完成 ===');
console.log('池天数 ' + statDays + ' / 池记录 ' + meta.poolRecords + ' / 候选(去重前) ' + statTotal);
console.log('未覆盖K线(剔除) ' + statNoKline + ' / T+1一字剔除 ' + statOneWord + ' / 信号日一字剔除 ' + statSigOneWord + ' / 除权或路径不足剔除 ' + statExDiv);
for (const k in byStrategy) console.log('  ' + byStrategy[k].title.padEnd(28) + ' picks=' + byStrategy[k].picks.length);
console.log('真实跌停/炸板命中天数 ' + statDtDays + '/' + statDays + '；九二情绪周期分布 ' + JSON.stringify(statZfPeriod));
console.log('输出 ' + OUTF + ' (' + (js.length / 1048576).toFixed(2) + 'MB)');
