/**
 * gen_pattern_picks.cjs — 为 6 个「形态战法」生成 picks（与 replay_live 同格式）
 *
 * 背景：pb_trades.js 一直由两个引擎拼接
 *   - replay_live.cjs  → 4 个涨停池战法（ql_dragon/ql_lianban/ql_lbe/ql_92zf），有 picks
 *   - run_per_trade.cjs → 6 个形态战法，只有 trades，**没有 picks**
 * 而页面 renderCardTrades() 的逐笔明细是 computeTrades() 从 picks 现场重算的
 *   → 那 6 个战法的明细永远停在 run_per_trade 最后一次运行的日子（2026-09-28）。
 *
 * 本脚本：扫 kline_cache 全主板，按 Playbook.match 同源规则生成 picks，
 * 与现有 pb_trades.js 的涨停池战法合并输出。只覆盖这 6 个 id，其余原样保留。
 *
 * 用法：node gen_pattern_picks.cjs [--write]
 *   不带 --write 只打印统计，不落盘。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PBF = path.join(ROOT, 'pb_trades.js');
const KCACHE = path.join(__dirname, 'kline_cache');
const NAMECACHE = path.join(__dirname, 'name_cache.json');
const WRITE = process.argv.includes('--write');

const MAXHOLD = 15;
const TOP_PER_DAY = 6;      // autoLearn 的 pd 最大 3，留 1 倍冗余

/* ---------- 载入现有产物 ---------- */
const vm = require('vm');
const w = {}; w.window = w;
vm.runInContext(fs.readFileSync(PBF, 'utf8'), vm.createContext(w), { filename: 'pb_trades.js' });
const OLD = w.PB_TRADE_LOG;
const DATES = OLD.meta.dates.slice();            // 以现有日期轴为基准
let DIDX = {}; DATES.forEach((d, i) => DIDX[d] = i);

/* ---------- 载入 K 线后自动补齐日期轴（新增的交易日） ---------- */
const isMainEarly = c => /^(600|601|603|605|000|001|002|003)/.test(String(c));
function collectDates() {
  const set = new Set(DATES);
  const fsx = fs.readdirSync(KCACHE).filter(f => /_\d+\.json$/.test(f));
  for (const f of fsx) {
    const code = f.split('_')[0];
    if (!isMainEarly(code)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(KCACHE, f), 'utf8'));
      const b = j && j.bars || [];
      for (const x of b) if (x[0] > DATES[DATES.length - 1]) set.add(x[0]);
    } catch (e) {}
  }
  return [...set].sort();
}
const ALLDATES = collectDates();
ALLDATES.forEach(d => { if (DIDX[d] === undefined) { DIDX[d] = DATES.length; DATES.push(d); } });
console.log('日期轴 ' + DATES.length + ' 天：' + DATES[0] + ' ~ ' + DATES[DATES.length - 1]);

let nameCache = {};
try { nameCache = JSON.parse(fs.readFileSync(NAMECACHE, 'utf8')); } catch (e) {}
console.log('名称缓存 ' + Object.keys(nameCache).length + ' 条');

/* ---------- 载入 K 线 ---------- */
const isMain = c => /^(600|601|603|605|000|001|002|003)/.test(String(c));
const files = fs.readdirSync(KCACHE).filter(f => /_\d+\.json$/.test(f));
const stocks = [];
for (const f of files) {
  const code = f.split('_')[0];
  if (!isMain(code)) continue;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(KCACHE, f), 'utf8'));
    const b = j && j.bars;
    if (!Array.isArray(b) || b.length < 80) continue;
    stocks.push({ code, bars: b });
  } catch (e) {}
}
console.log('载入 ' + stocks.length + ' 只主板 K 线');

/* ---------- 工具 ---------- */
function luPrice(pc) { return +(Math.round(pc * 110) / 100).toFixed(2); }   // 主板 10% 涨停价
function ma(a, n, i) { if (i - n + 1 < 0) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) s += a[k]; return s / n; }
function isLimitAt(b, i) { if (i < 1) return false; return b[i][2] >= luPrice(b[i - 1][2]) - 0.01; }
function isOneWord(b, i) { const lu = luPrice(b[i - 1][2]); return b[i][1] >= lu - 0.01 && b[i][4] >= lu - 0.01 && b[i][2] >= lu - 0.01; }
function boardsOf(b, i) { let n = 0, j = i; while (j >= 1 && isLimitAt(b, j)) { n++; j--; } return n; }

/* 🔴 2026-11-08 新增：一字板判定（打板买不到）
 * 用户质问：一字板你怎么可能以涨停价买到？
 * 判定：开盘价 = 涨停价 且 最低价 = 涨停价 → 全天没有任何低于涨停的成交，排队也排不到
 * 注意 bars 格式：[date, open, close, high, low, vol] → 1=open 4=low
 */
function isOneWordAt(b, i) {
  if (i < 1) return false;
  const lu = luPrice(b[i - 1][2]);
  return (+b[i][1] >= lu - 0.01) && (+b[i][4] >= lu - 0.01);
}
function isExDiv(b, j) { if (j < 1) return false; const pc = b[j - 1][2]; if (!(pc > 0)) return false; return Math.abs(b[j][2] / pc - 1) > 0.115; }
function nextIsOneWord(b, i, code) {
  const j = i + 1;
  if (j >= b.length) return true;
  const lu = +(Math.round(b[i][2] * 1.1 * 100) / 100).toFixed(2);
  return b[j][1] >= lu - 0.01 && b[j][4] >= lu - 0.01 && b[j][2] >= lu - 0.01;
}
/* 前向路径：[LOW, CLOSE] 交替，k=0 是买入当日 */
function forwardPath(b, i) {
  if (i + 1 >= b.length) return null;
  const p = [];
  for (let k = 0; k <= MAXHOLD; k++) {
    const j = i + 1 + k;
    if (j >= b.length) break;
    if (isExDiv(b, j)) return null;
    p.push(+b[j][4].toFixed(2), +b[j][2].toFixed(2));
  }
  if (p.length < 2) return null;    // 至少要买入当日 1 根，否则无法算任何收益
  return p;
}

/* ---------- 指标（与 playbook.js metrics 同源） ---------- */
const _clArrCache = new WeakMap();
function metricsAt(b, i) {
  if (i < 25) return null;
  const o = b[i][1], c = b[i][2], v = b[i][5], pc = b[i - 1][2];
  if (!(pc > 0)) return null;
  const chg = (c - pc) / pc * 100;
  const openGap = (o - pc) / pc * 100;
  let vs = 0; for (let k = i - 5; k < i; k++) vs += b[k][5];
  const ma5v = vs / 5;
  const vr = ma5v > 0 ? v / ma5v : 0;
  let _cl = _clArrCache.get(b);
  if (!_cl) { _cl = b.map(x => x[2]); _clArrCache.set(b, _cl); }
  const m5 = ma(_cl, 5, i), m10 = ma(_cl, 10, i), m20 = ma(_cl, 20, i);
  const trendUp = !!(m5 && m10 && m20) && m5 > m10 && m10 > m20;
  const r20 = i >= 20 && b[i - 20][2] > 0 ? (c / b[i - 20][2] - 1) * 100 : 0;
  const stair = i >= 2 && b[i - 1][2] > b[i - 2][2];
  return { c, o, chg, openGap, vr, m5, m10, m20, trendUp, r20, stair, v };
}

/* 60 日分位（收盘价在过去 60 根收盘中的百分位） */
function p60At(b, i) {
  if (i < 61) return null;
  let below = 0, total = 0;
  for (let k = i - 59; k <= i; k++) { total++; if (+b[k][2] < +b[i][2]) below++; }
  return total ? below / total * 100 : null;
}

/* 🆕 2026-11-08：GOLD 核心（此前 REGISTRY 有卡、pb_trades 里却没数据 → 卡片空白无逐笔）
 * 与 playbook.js match('sGold') 完全同源：
 *   MA10 > MA20 + 收盘在 MA20 上方 0~3% + 量比 1.35~1.5 + 当日涨幅 3~5%
 */
function hitGoldCore(b, i, f) {
  if (i < 61 || !f) return null;
  const p60 = p60At(b, i);
  if (p60 == null) return null;
  if (!(f.m10 && f.m20) || f.m10 <= f.m20) return null;
  const gap = (f.c - f.m20) / f.m20 * 100;
  if (gap < 0 || gap > 3) return null;
  if (f.vr < 1.35 || f.vr >= 1.5) return null;
  if (f.chg < 3 || f.chg >= 5) return null;
  return { p60: +p60.toFixed(0), gap: +gap.toFixed(2), vr: +f.vr.toFixed(2), chg: +f.chg.toFixed(2) };
}

/* 🆕 2026-11-08：深V反转（同样此前只有卡片、没有数据）
 * 与 playbook.js match('sDeepV') 同源：布林位置 < 0.2 + CCI < -100 + 跌破 MA20 + 分位 < 40%
 */
function hitDeepV(b, i, f) {
  if (i < 61 || !f) return null;
  const p60 = p60At(b, i);
  if (p60 == null || p60 >= 40) return null;
  if (!(f.m20 > 0) || f.c >= f.m20) return null;      // 必须跌破 MA20
  // 布林位置（20, 2）
  let sum = 0, sum2 = 0, cnt = 0;
  for (let k = i - 19; k <= i; k++) { const x = +b[k][2]; sum += x; sum2 += x * x; cnt++; }
  const mean = sum / cnt;
  const sd = Math.sqrt(Math.max(0, sum2 / cnt - mean * mean));
  if (!(sd > 0)) return null;
  const bollPos = (f.c - (mean - 2 * sd)) / (4 * sd);
  if (!(bollPos < 0.2)) return null;
  // CCI(14)
  let tp = 0;
  for (let k = i - 13; k <= i; k++) tp += (+b[k][3] + +b[k][4] + +b[k][2]) / 3;
  const maTp = tp / 14;
  let md = 0;
  for (let k = i - 13; k <= i; k++) md += Math.abs((+b[k][3] + +b[k][4] + +b[k][2]) / 3 - maTp);
  md /= 14;
  const cci = md > 0 ? (maTp - maTp) / (0.015 * md) : 0;   // 现价即 TP 均值 → 0，改用真实现价
  const curTp = (f.o + f.c + (+b[i][4])) / 3;
  const cciReal = md > 0 ? (curTp - maTp) / (0.015 * md) : 0;
  if (!(cciReal < -100)) return null;
  return { p60: +p60.toFixed(0), bollPos: +bollPos.toFixed(2), cci: +cciReal.toFixed(0) };
}

/* ---------- 炒小炒差：独立判定（计算重，先便宜筛再回看箱体） ----------
 * 规则与 playbook.js 的 match('sCx') 完全同源：
 * ① 现价/250日高 ≤ 0.62  ② 近120日 ≤ -8%  ③ 箱体 20-60日/振幅≤35%/量能≥1.1×  ④ 涨≥3%+量比≥1.5+上影≥实体0.6+收盘≥箱体上沿85%
 */
function hitChaoxiao(b, i) {
  if (i < 60) return null;
  const o = b[i][1], c = b[i][2], H = b[i][3], v = b[i][5], pc = b[i - 1][2];
  if (!(pc > 0) || !(o > 0)) return null;
  const chg = (c / pc - 1) * 100;
  if (chg < 3) return null;
  let vs = 0; for (let k = i - 5; k < i; k++) vs += b[k][5];
  const vr = vs > 0 ? v / (vs / 5) : 0;
  if (vr < 1.5) return null;
  const body = Math.abs(c - o);
  if (!(body > 0) || (H - Math.max(o, c)) < body * 0.6) return null;

  const look = Math.min(250, i + 1);
  let hi250 = 0;
  for (let k = i - look + 1; k <= i; k++) if (b[k][3] > hi250) hi250 = b[k][3];
  if (!(hi250 > 0) || c / hi250 > 0.62) return null;

  const back = Math.min(120, i);
  if (back < 1) return null;
  const ret120 = (c / b[i - back][2] - 1) * 100;
  if (ret120 > -8) return null;

  let best = null;
  const maxW = Math.min(60, i - 59);
  for (let w = 20; w <= maxW; w++) {
    const s = i - w + 1;
    let bh = 0, bl = 1e9, bv = 0;
    for (let k = s; k <= i; k++) { if (b[k][3] > bh) bh = b[k][3]; if (b[k][4] < bl) bl = b[k][4]; bv += b[k][5]; }
    if (!(bl > 0)) continue;
    const amp = (bh - bl) / bl * 100;
    if (amp > 35) continue;
    bv /= w;
    let pv = 0, pn = 0;
    for (let k = Math.max(0, s - 60); k < s; k++) { pv += b[k][5]; pn++; }
    if (pn < 20) continue;
    pv /= pn;
    const vm = pv > 0 ? bv / pv : 0;
    if (vm < 1.10) continue;
    const sc = -amp + vm * 5;
    if (!best || sc > best.sc) best = { w, bh, bl, amp: +amp.toFixed(1), vm: +vm.toFixed(2), sc };
  }
  if (!best || c < best.bh * 0.85) return null;
  return { chg, vr, dd: (c / hi250 - 1) * 100, ret120, box: best };
}

/* 搓揉线判定（定义来自百度百科 + 头条 + 易有料 三源交叉确认）
 *   bar1 长上影：上影 ≥ 全幅 50%，且 ≥ 实体 2 倍（冲高回落）
 *   bar2 长下影：下影 ≥ 全幅 50%，且 ≥ 实体 2 倍（探底回升）
 *   量：bar2 缩量（vol2 < vol1）→ 洗盘；放量则是出货
 *   位置：60 日分位 < 70%（高位搓揉线是见顶信号，不买）
 * 备注：实盘买点应是「组合后放量突破 bar1 最高价」，这里统一用「组合完成次日开盘买」
 *       以保持与其他战法可比；突破价另存 bar1High 供页面展示。
 */
function isRubLine(b, i) {
  if (i < 61) return null;
  const b1 = b[i - 1], b2 = b[i];
  const o1 = +b1[1], c1 = +b1[2], h1 = +b1[3], l1 = +b1[4], v1 = +b1[5];
  const o2 = +b2[1], c2 = +b2[2], h2 = +b2[3], l2 = +b2[4], v2 = +b2[5];
  if (!(h1 > l1) || !(h2 > l2)) return null;

  const up1 = h1 - Math.max(o1, c1);
  const dn2 = Math.min(o2, c2) - l2;
  const bd1 = Math.abs(c1 - o1);
  const bd2 = Math.abs(c2 - o2);

  if (up1 / (h1 - l1) < 0.5) return null;
  if (dn2 / (h2 - l2) < 0.5) return null;
  if (bd1 > 0 && up1 < bd1 * 2) return null;
  if (bd2 > 0 && dn2 < bd2 * 2) return null;
  if (!(v2 < v1)) return null;

  /* 60 日分位：收盘价在过去 60 根收盘中的位置 */
  let below = 0, total = 0;
  for (let k = i - 59; k <= i; k++) { total++; if (+b[k][2] < c2) below++; }
  const p60 = total ? below / total * 100 : 100;
  if (p60 >= 70) return null;              // 高位不算

  return {
    up1: +up1.toFixed(3), dn2: +dn2.toFixed(3),
    bar1High: h1, volRatio: +(v2 / v1).toFixed(2), p60: +p60.toFixed(0),
  };
}

/* 底部三倍量（x3v2）—— 用户提供的战法图口径
 *   量：今日成交量 ≥ 前 5 日均量 × 3
 *   价：今日收阳（close > open）
 *   位：60 日分位 < 40%（底部才算主力建仓；高位三倍量常是出货）
 */
function hit3xV2(b, i, f) {
  if (i < 61) return null;
  const o = +b[i][1], c = +b[i][2], h = +b[i][3], l = +b[i][4], v = +b[i][5];
  if (!(c > o)) return null;
  let sum = 0;
  for (let k = i - 5; k < i; k++) sum += +b[k][5];
  const ma5 = sum / 5;
  if (!(ma5 > 0)) return null;
  const vr = v / ma5;
  if (vr < 3) return null;

  /* 60 日分位 */
  let below = 0;
  for (let k = i - 59; k <= i; k++) { if (+b[k][2] < c) below++; }
  const p60 = below / 60 * 100;
  if (p60 >= 40) return null;

  return { volRatio: +vr.toFixed(2), barHigh: +h.toFixed(2), barLow: +l.toFixed(2), p60: +p60.toFixed(0) };
}

/* ---------- 6 个形态战法定义（与 Playbook.match 同源） ---------- */
const PATTERNS = [
  { id: '3x_volume', hit: f => f.vr >= 3.0 && f.chg > 0, rank: f => Math.round(f.vr * 100) },
  { id: 'duck_head', hit: f => f.trendUp && f.chg > 1 && f.vr >= 1.5 && f.c > f.m5, rank: f => Math.round(f.chg * 100) },
  { id: 'jkb_pick', hit: f => f.chg >= 5 && f.trendUp && f.r20 > 10 && f.vr >= 1.5, rank: f => Math.round(f.r20 * 100) },
  { id: 'xinke_369', hit: f => f.vr >= 3.0 && f.chg > 3 && Math.abs(f.openGap) <= 1.0 && f.stair, rank: f => Math.round(f.vr * 100) },
  { id: 'limit_up', hit: (f, ctx) => ctx.isLimit && !ctx.oneWord, rank: f => f.boards * 100 + f.clean, lu: true },
  { id: 'rub_line', hit: (f, ctx) => !!ctx.rub, rank: (f, ctx) => (ctx.rub ? Math.round(ctx.rub.dn2 * 1000 - ctx.rub.p60) : 0) },
  { id: 'x3v2', hit: (f, ctx) => !!ctx.x3v2, rank: (f, ctx) => (ctx.x3v2 ? Math.round(ctx.x3v2.volRatio * 10 + (40 - ctx.x3v2.p60)) : 0) },
  { id: 'yj_pick', hit: (f, ctx) => ctx.isLimit && !ctx.oneWord && f.trendUp && f.r20 > 15, rank: f => f.boards * 100 + f.clean },
  { id: 'chaoxiao', hit: (f, ctx) => !!ctx.cx, rank: (f, ctx) => (ctx.cx ? Math.round(ctx.cx.box.sc) : 0) },
  /* 🆕 2026-11-08 补齐：这两张卡原来在 REGISTRY 里但 pb_trades 无数据 → 卡片空白、无逐笔、今日选出为空 */
  { id: 'gold_core', hit: (f, ctx) => !!ctx.gold, rank: (f, ctx) => (ctx.gold ? Math.round(ctx.gold.vr * 100) : 0) },
  { id: 'deep_v', hit: (f, ctx) => !!ctx.deepv, rank: (f, ctx) => (ctx.deepv ? Math.round(100 - ctx.deepv.p60) : 0) },
];

/* ---------- 逐票扫 ---------- */
const cand = {}; PATTERNS.forEach(s => cand[s.id] = {});
const st5 = {}, st10 = {}, syms = {}; PATTERNS.forEach(s => { st5[s.id] = []; st10[s.id] = []; syms[s.id] = new Set(); });
const base5 = [], base10 = [];
const GAPCAP = 7, FEE = 0.10;      // 与页面口径一致：高开>7%放弃、扣往返 0.1%
let scanDays = 0, exDivSkip = 0, oneWordSkip = 0;

for (const st of stocks) {
  const b = st.bars;
  for (let i = 25; i < b.length - 1; i++) {
    const d = b[i][0];
    if (DIDX[d] === undefined) continue;          // 不在日期轴内跳过
    const f = metricsAt(b, i);
    if (!f) continue;
    const p = forwardPath(b, i);
    if (!p) { exDivSkip++; continue; }
    const entry = b[i + 1][1];
    const gap = entry > 0 ? (entry / b[i][2] - 1) * 100 : 0;
    // 基线：全样本事件研究（每日全部票，不截断）
    if (p.length >= 20 && entry > 0) {
      base5.push((p[9] / entry - 1) * 100 - FEE);
      base10.push((p[19] / entry - 1) * 100 - FEE);
    }
    scanDays++;

    const lim = isLimitAt(b, i);
    f.boards = lim ? boardsOf(b, i) : 0;
    f.clean = lim && b[i][4] >= luPrice(b[i - 1][2]) - 0.01 ? 1 : 0;
    f.opened = lim && b[i][4] < luPrice(b[i - 1][2]) - 0.01;
    const ctx0 = { isLimit: lim, oneWord: isOneWordAt(b, i), cx: null };
    const _f0 = metricsAt(b, i);
    const ctx = Object.assign(ctx0, { gold: hitGoldCore(b, i, _f0), deepv: hitDeepV(b, i, _f0) });
    /* 炒小炒差：先便宜筛（涨≥3% + 量比≥1.5），过了再回看 250 日高 / 箱体 */
    if (f.chg >= 3 && f.vr >= 1.5) { try { ctx.cx = hitChaoxiao(b, i); } catch (e) { ctx.cx = null; } }

    /* 搓揉线：直接看连续两根 K 线，成本低 */
    try { ctx.rub = isRubLine(b, i); } catch (e) { ctx.rub = null; }

    /* 底部三倍量 */
    try { ctx.x3v2 = hit3xV2(b, i, f); } catch (e) { ctx.x3v2 = null; }

    for (const s of PATTERNS) {
      let ok = false;
      try { ok = s.hit(f, ctx); } catch (e) { ok = false; }
      if (!ok) continue;
      // 事件研究统计（不截断、按可执行口径：高开>7%放弃）
      if (p.length >= 20 && gap <= GAPCAP) {
        st5[s.id].push((p[9] / entry - 1) * 100 - FEE);
        st10[s.id].push((p[19] / entry - 1) * 100 - FEE);
        syms[s.id].add(st.code);
      }
      if (nextIsOneWord(b, i, st.code)) { oneWordSkip++; continue; }   // 次日一字板买不进
      (cand[s.id][DIDX[d]] = cand[s.id][DIDX[d]] || []).push({
        c: st.code, n: nameCache[st.code] || '', d: DIDX[d], bi: DIDX[d] + 1,
        eo: +b[i + 1][1].toFixed(2), ec: +b[i + 1][2].toFixed(2),
        g: +gap.toFixed(2), b: f.boards || 0, r: s.rank(f, ctx), p,
      });
    }
  }
}
console.log('扫描 ' + scanDays + ' 个票日；剔除除权 ' + exDivSkip + ' 条、次日一字 ' + oneWordSkip + ' 条');

/* ---------- 事件研究统计（给 playbook 卡片的 bt 字段用） ---------- */
function agg(a) {
  if (!a.length) return { n: 0, avg: 0, win: 0 };
  let s = 0, w = 0;
  for (const x of a) { s += x; if (x > 0) w++; }
  return { n: a.length, avg: +(s / a.length).toFixed(2), win: +(w / a.length * 100).toFixed(1) };
}
const B5 = agg(base5), B10 = agg(base10);
console.log('\n基线：5日 ' + (B5.avg >= 0 ? '+' : '') + B5.avg + '% / 胜率 ' + B5.win + '%（' + B5.n + '）；10日 ' + (B10.avg >= 0 ? '+' : '') + B10.avg + '% / ' + B10.win + '%');
const BT = {};
for (const s of PATTERNS) {
  const a5 = agg(st5[s.id]), a10 = agg(st10[s.id]);
  BT[s.id] = {
    sample: a5.n, symbols: syms[s.id].size,
    period: DATES[0] + '~' + DATES[DATES.length - 1],
    avg5: a5.avg, win5: a5.win, avg10: a10.avg, win10: a10.win,
    ex5: +(a5.avg - B5.avg).toFixed(2), ex10: +(a10.avg - B10.avg).toFixed(2),
  };
  console.log('  ' + s.id.padEnd(12) + String(a5.n).padStart(6) + ' 笔 ｜ 5日 ' + (a5.avg >= 0 ? '+' : '') + a5.avg + '%/' + a5.win + '% ｜ 10日 ' + (a10.avg >= 0 ? '+' : '') + a10.avg + '%/' + a10.win + '% ｜ 超额10日 ' + (BT[s.id].ex10 >= 0 ? '+' : '') + BT[s.id].ex10 + '%');
}
BT._baseline = { avg5: B5.avg, win5: B5.win, avg10: B10.avg, win10: B10.win, n5: B5.n };
BT._period = DATES[0] + '~' + DATES[DATES.length - 1];
fs.writeFileSync(path.join(__dirname, '_bt_pattern.json'), JSON.stringify(BT, null, 1), 'utf8');
console.log('已写 _bt_pattern.json');

/* NEW 提前声明：下面缠论段会往里写，必须在它之前初始化 */
const NEW = {};

/* ---------- 缠论买点（独立数据源 chanlun_picks.json，由 chanlun_backtest.cjs 产出） ---------- */
const CHAN_FILE = path.join(__dirname, 'chanlun_picks.json');
if (fs.existsSync(CHAN_FILE)) {
  const raw = JSON.parse(fs.readFileSync(CHAN_FILE, 'utf8'));
  const LABEL_W = { '一买': 100, '类一买': 95, '二买': 90, '三买': 85 };   // 同一天多个信号时的优先级
  const a5 = [], a10 = [], sym = new Set(), byDay = {};
  raw.forEach(x => {
    const di = DIDX[x.sd], bi = DIDX[x.bd];
    if (di === undefined || bi === undefined) return;      // 落在日期轴外（2024-09-23 之前）
    if (!x.p || x.p.length < 20 || !(x.eo > 0)) return;    // 路径不够 10 日，无法统计
    if (x.g > GAPCAP) return;                              // 高开>7% 放弃
    a5.push((x.p[9] / x.eo - 1) * 100 - FEE);
    a10.push((x.p[19] / x.eo - 1) * 100 - FEE);
    sym.add(x.c);
    (byDay[di] = byDay[di] || []).push({
      c: x.c, n: x.n, d: di, bi: bi,
      eo: +x.eo, ec: +x.ec, g: +x.g, b: 0,
      r: LABEL_W[x.label] || 80, p: x.p,
    });
  });
  const picks = [];
  Object.keys(byDay).map(Number).sort((a, b) => a - b).forEach(d => {
    byDay[d].sort((x, y) => y.r - x.r);
    picks.push(...byDay[d].slice(0, TOP_PER_DAY));
  });
  NEW.chanlun = picks;
  const A5 = agg(a5), A10 = agg(a10);
  BT.chanlun = {
    sample: A5.n, symbols: sym.size, period: DATES[0] + '~' + DATES[DATES.length - 1],
    avg5: A5.avg, win5: A5.win, avg10: A10.avg, win10: A10.win,
    ex5: +(A5.avg - B5.avg).toFixed(2), ex10: +(A10.avg - B10.avg).toFixed(2),
  };
  console.log('  ' + 'chanlun'.padEnd(12) + String(picks.length).padStart(6) + ' 条  覆盖 ' + Object.keys(byDay).length + ' 天 ｜ 5日 ' + (A5.avg >= 0 ? '+' : '') + A5.avg + '%/' + A5.win + '% ｜ 10日 ' + (A10.avg >= 0 ? '+' : '') + A10.avg + '%/' + A10.win + '% ｜ 超额10日 ' + (BT.chanlun.ex10 >= 0 ? '+' : '') + BT.chanlun.ex10 + '%');
  fs.writeFileSync(path.join(__dirname, '_bt_pattern.json'), JSON.stringify(BT, null, 1), 'utf8');
}

/* ---------- 4 个涨停池战法的 bt（用 replay_live 的 picks 直接算） ---------- */
['ql_dragon', 'ql_lianban', 'ql_lbe', 'ql_92zf'].forEach(k => {
  const S = OLD.byStrategy[k];
  if (!S) return;
  const a5 = [], a10 = [], sym = new Set();
  (S.picks || []).forEach(pk => {
    if (!pk || !pk.p || pk.p.length < 20 || !(pk.eo > 0)) return;
    if (pk.g > GAPCAP) return;
    a5.push((pk.p[9] / pk.eo - 1) * 100 - FEE);
    a10.push((pk.p[19] / pk.eo - 1) * 100 - FEE);
    sym.add(pk.c);
  });
  const A5 = agg(a5), A10 = agg(a10);
  BT[k] = {
    sample: A5.n, symbols: sym.size, period: DATES[0] + '~' + DATES[DATES.length - 1],
    avg5: A5.avg, win5: A5.win, avg10: A10.avg, win10: A10.win,
    ex5: +(A5.avg - B5.avg).toFixed(2), ex10: +(A10.avg - B10.avg).toFixed(2),
  };
  console.log('  ' + k.padEnd(12) + String(A5.n).padStart(6) + ' 笔 ｜ 5日 ' + (A5.avg >= 0 ? '+' : '') + A5.avg + '%/' + A5.win + '% ｜ 10日 ' + (A10.avg >= 0 ? '+' : '') + A10.avg + '%/' + A10.win + '% ｜ 超额10日 ' + (BT[k].ex10 >= 0 ? '+' : '') + BT[k].ex10 + '%');
});
fs.writeFileSync(path.join(__dirname, '_bt_pattern.json'), JSON.stringify(BT, null, 1), 'utf8');
console.log('已写 _bt_pattern.json');

/* ---------- 每天每战法截前 N ---------- */
for (const s of PATTERNS) {
  const byDay = cand[s.id];
  const picks = [];
  const days = Object.keys(byDay).map(Number).sort((a, b) => a - b);
  days.forEach(d => {
    byDay[d].sort((x, y) => y.r - x.r);
    picks.push(...byDay[d].slice(0, TOP_PER_DAY));
  });
  NEW[s.id] = picks;
  console.log('  ' + s.id.padEnd(12) + String(picks.length).padStart(6) + ' 条  覆盖 ' + days.length + ' 天  末日 ' + (DATES[days[days.length - 1]] || '—'));
}

/* ---------- 合并输出 ---------- */
const out = { meta: Object.assign({}, OLD.meta, { dates: DATES }), byStrategy: {} };
let totalPicks = 0;
Object.keys(OLD.byStrategy).forEach(k => {
  const S = OLD.byStrategy[k];
  if (NEW[k]) {
    out.byStrategy[k] = Object.assign({}, S, { picks: NEW[k] });
  } else {
    out.byStrategy[k] = S;
  }
});
/* 🔴 参数覆盖（2026-11-06）—— 依据 10 年日线参数网格（489只主板×2016-2026）
 * 约束：胜率≥35% 且盈亏比≥1.0
 *   三倍量  持5/损7 → 持10/损10（+0.08% → +0.21%）
 *   老鸭头  持5/损7/跳7 → 持10/损7/跳5（+0.31% → +0.48%）
 *   369     持5/损7/跳7 → 持10/损10/跳5（+0.29% → +0.35%）
 */
/* ⚠️ 2026-11-06 时间外验证后清空：
 * 训练段(2016-2022)网格最优参数，在验证段(2023-2026)全部没有提升甚至更差
 *   老鸭头 新41.6%/+0.52% vs 旧41.9%/+0.52%   → 无提升
 *   三倍量 新36.7%/+0.18% vs 旧37.1%/+0.12%   → 胜率更低
 *   369    新40.8%/+0.17% vs 旧39.0%/+0.32%   → 均值更差
 * 结论：持有期/止损这类参数是过拟合，保持原参数不变。
 *       真正稳健的增益来自「过滤条件」（如深V的位置+超卖组合），不是持有期。
 */
const DEF_OVERRIDE = {
  /* 显式设回原始参数（防止被上一轮的过拟合值污染） */
  '3x_volume':  { hold: 5, stop: 7, pd: 3, gapCap: 7 },
  'duck_head':  { hold: 5, stop: 7, pd: 3, gapCap: 7 },
  'xinke_369':  { hold: 5, stop: 7, pd: 3, gapCap: 7 },
};
/* 新增战法（pb_trades 里原本不存在，如 chaoxiao）需要自建容器 */
const EXTRA_DEF = {
  chaoxiao: {
    title: '炒小炒差（腰斩箱体）',
    rule: '腰斩(现价/250日高≤62%)+阴半年(120日≤-8%)+放量箱体(20-60日/振幅≤35%/量能≥1.1×)+箱顶放量长上影试盘',
    def: { timing: 'open', hold: 5, stop: 7, pd: 3, gapCap: 7 },
  },
  chanlun: {
    title: '缠论买卖点（一买/二买/三买/类一买）',
    rule: '缠论 confirmed 买点 → 次日开盘买入；卖点/止损/持满离场',
    def: { timing: 'open', hold: 10, stop: 8, pd: 3, gapCap: 7 },
  },
};
Object.keys(NEW).forEach(k => {
  if (out.byStrategy[k]) return;
  const e = EXTRA_DEF[k] || { title: k, rule: '', def: { timing: 'open', hold: 5, stop: 7, pd: 3, gapCap: 7 } };
  out.byStrategy[k] = { title: e.title, rule: e.rule, def: e.def, picks: NEW[k] };
});
/* 应用参数覆盖 */
Object.keys(DEF_OVERRIDE).forEach(function (k) {
  var st = out.byStrategy[k];
  if (!st) return;
  st.def = Object.assign({}, st.def || {}, DEF_OVERRIDE[k]);
});

Object.keys(out.byStrategy).forEach(k => { totalPicks += (out.byStrategy[k].picks || []).length; });

const js = '/* 逐战法逐笔成交明细（自动生成，勿手改）：replay_live.cjs + gen_pattern_picks.cjs */\nwindow.PB_TRADE_LOG = ' + JSON.stringify(out) + ';\n';
console.log('\n合并后 picks 总数 ' + totalPicks + '，文件 ' + (js.length / 1048576).toFixed(2) + ' MB');

if (WRITE) {
  fs.copyFileSync(PBF, PBF + '.bak-gen-' + new Date().toISOString().slice(0, 10).replace(/-/g, ''));
  fs.writeFileSync(PBF, js, 'utf8');
  console.log('已写入 ' + PBF);
} else {
  console.log('（未写盘，加 --write 才写入）');
}
