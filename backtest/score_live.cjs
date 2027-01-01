/* P1-real 步骤2：四套「实盘」评分的 Node 逐行移植
 *
 * 目的：让回测"测的就是实盘用的选股逻辑"，替换 run_pool.cjs 里的玩具代理规则。
 * 逐行对齐来源（均已读源码核过，非猜测）：
 *   - 擒龙 scoreDragon      : app.js:8844-8933
 *   - 擒龙 getDragonSentiment: app.js:8935-8945
 *   - 主升 LBE 常量         : lbe.js:25-65
 *   - 主升 preFilter(8类)   : lbe.js:176-204
 *   - 主升 scoreDragon(9维) : lbe.js:208-299  ⚠️ 与擒龙版权重不同（故意保留）
 *   - 主升 getSentiment     : lbe.js:303-334（含梯队断层/positionCoeff）
 *   - 封板质量 sealQualityScore: lbe.js:105-127 / lianban.js:50-71（两处一致）
 *   - LL 参数 P             : lianban.js:14-28
 *   - LL buildSnapshot      : lianban.js:96-140
 *   - LL buildSectorStats   : lianban.js:172-181；layer4:184-198
 *   - LL compositeScore     : lianban.js:201-235
 *   - 九二 情绪阈值/选择    : 92zhanfa.js:29-32 / 228-320
 *
 * 数据映射：同花顺 limit_up_pool → parseZTB 风格条目（见 mapThsRecord）
 */
'use strict';

/* ============ 常量（逐行对齐源码） ============ */
const LBE = {
  EARLY_SEAL_CUTOFF: 600, TAIL_SEAL_MINUTE: 870,
  DEAD_TURNOVER_THRESHOLD: 40,
  MIN_MARKET_CAP: 20e8, MAX_MARKET_CAP: 200e8,
  MAX_OPEN_COUNT: 3, MIN_CONSECUTIVE_DAYS: 2, NEW_LISTING_MIN_DAYS: 60,
  BID_AMOUNT_RATIO: 0.05, BID_AMOUNT_MIN_WAN: 2000,
  SCORE_VOLUME_WEIGHT: 25, SCORE_BROKEN_WEIGHT: 20, SCORE_SECTOR_WEIGHT: 25,
  SCORE_HEIGHT_WEIGHT: 15, SCORE_SEAL_WEIGHT: 15,
  SECTOR_HEAT_FULLMARK: 5, SECTOR_SCORE_THRESHOLD: 50,
  VOLUME_RATIO_THRESHOLD: 1.3, STRONG_VOLUME_RATIO: 1.8, VOL_RATIO_MAX_CAP: 15, MA_PERIOD: 5,
  CORE_POOL_MAX: 5, TRACK_POOL_MAX: 8,
};

const P = {
  min_consecutive_days: 2, new_listing_min_days: 60, volume_lookback: 10,
  volume_ratio_threshold: 1.5, strong_volume_ratio: 2.0,
  sector_score_threshold: 50.0, sector_heat_fullmark: 5, max_open_count: 10,
  score_volume_weight: 25, score_broken_weight: 20, score_sector_weight: 25,
  score_height_weight: 15, score_seal_weight: 15,
};

// 九二 情绪周期阈值（92zhanfa.js:29-32；yd=昨日涨停溢价，历史不可得→实现时跳过该项）
const ZF_THRESHOLDS = {
  主升期:     { zt: [60, 9999], dt: [0, 5],      boards: [5, 99], ztRate: [0, 25],     yd: [3, 9999] },
  高位震荡期: { zt: [40, 60],   dt: [5, 10],     boards: [4, 5],  ztRate: [25, 30],    yd: [1, 3] },
  退潮期:     { zt: [20, 40],   dt: [10, 20],    boards: [3, 4],  ztRate: [30, 40],    yd: [-1, 1] },
  冰点期:     { zt: [0, 30],    dt: [15, 9999],  boards: [0, 3],  ztRate: [35, 9999],  yd: [-9999, -1] },
};

/* ============ 工具 ============ */
/* 对齐 app.js:7449-7454：空值返回 9999（板块龙头排序时排最后，非排最前） */
function sealMinutes(timeStr) {
  if (!timeStr) return 9999;
  const p = String(timeStr).split(':');
  const h = parseInt(p[0], 10) || 0, m = parseInt(p[1], 10) || 0;
  if (isNaN(h) || isNaN(m)) return 9999;
  return h * 60 + m;
}
/* 同花顺 first/last_limit_up_time 为 Unix 秒（实测：按 UTC+8 解码落在 9:30-15:00 交易时段） */
function tsToSealStr(ts) {
  /* 🔴 2026-11-08 修：两种数据源格式不同
   *   同花顺 dataapi（2026-09-30 及之前）：Unix 秒，如 '1790748529'
   *   选股宝 flash-api（2026-10-26 起）    ：'HH:MM:SS' 字符串，如 '11:27:45'
   * 原实现只认 Unix 秒 → 选股宝那批 firstSeal 全变成空串 →
   *   sealMinutes('') 返回 9999 → 主升引擎「尾盘板剔除」(>=TAIL_SEAL_MINUTE) 把所有票干掉 →
   *   表现为「主升引擎的信号停在 2026-09-30」（用户看到的「数据不更新」之一）
   */
  if (ts == null || ts === '') return '';
  const raw = String(ts).trim();
  // 已经是 HH:MM:SS 或 HH:MM 格式，直接用
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(raw)) {
    const parts = raw.split(':');
    return String(parseInt(parts[0], 10)).padStart(2, '0') + ':' +
      String(parseInt(parts[1], 10)).padStart(2, '0') + ':' +
      (parts[2] != null ? String(parseInt(parts[2], 10)).padStart(2, '0') : '00');
  }
  const t = Number(raw);
  if (!t || !isFinite(t)) return '';
  const d = new Date(t * 1000 + 8 * 3600 * 1000); // 转北京时间后取 UTC 字段
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return hh + ':' + mm + ':' + ss;
}
/* high_days: "首板" | "2天2板" | "4天4板" → 连板数 */
function parseBoards(highDays) {
  if (highDays == null) return 0;
  const s = String(highDays);
  const m = s.match(/(\d+)\s*天\s*(\d+)\s*板/);
  if (m) return parseInt(m[2], 10) || 0;
  if (/首板/.test(s)) return 1;
  const n = parseInt(s, 10);
  return isNaN(n) ? 0 : n;
}
/* 成交额：同花顺池无此字段，用 换手率% × 流通市值 反推（换手率=成交额/流通市值） */
function deriveTurnover(turnoverRatePct, marketCap) {
  const hs = Number(turnoverRatePct) || 0, cap = Number(marketCap) || 0;
  return (hs > 0 && cap > 0) ? (hs / 100) * cap : 0;
}
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

/* ============ 同花顺记录 → parseZTB 风格条目 ============ */
/* 注：industry 采用 reason_type 的主标签（同花顺给的是题材串，如"商业航天+机器人+..."），
 *     与东财 hybk 行业口径不同，已在 meta 标注。 */
function mapThsRecord(rec) {
  const industryRaw = rec.reason_type || rec.industry || '';
  const industry = (String(industryRaw).split('+')[0] || '其他').trim() || '其他';
  const boards = parseBoards(rec.high_days != null ? rec.high_days : rec.high_days_value);
  const firstSeal = tsToSealStr(rec.first_limit_up_time);
  const lastSeal = tsToSealStr(rec.last_limit_up_time);
  const marketCap = Number(rec.currency_value) || 0;
  const turnoverRate = Number(rec.turnover_rate) || 0;
  return {
    code: String(rec.code || ''),
    name: rec.name || '',
    price: Number(rec.latest) || 0,
    change: Number(rec.change_rate) || 0,
    industry,
    industryRaw: String(industryRaw),
    boards,
    zbc: (rec.open_num != null ? Number(rec.open_num) : 0),
    turnover: deriveTurnover(turnoverRate, marketCap),
    turnoverRate,
    marketCap,
    fund: 0,                       // 池无此字段；由 fetch_fund_em.cjs 补，缺省 0（因子5中性）
    firstSeal,
    lastSeal,
    ztType: rec.limit_up_type || '换手板',
    order_amount: Number(rec.order_amount) || 0,   // 封单金额
    order_volume: Number(rec.order_volume) || 0,   // 封单量
    is_again_limit: Number(rec.is_again_limit) || 0,
    market_type: rec.market_type || '',
  };
}

/* ============ 情绪：擒龙版（app.js:8935-8945） ============ */
function getDragonSentiment(ztb) {
  if (!ztb.length) return { label: '数据不足', cls: 'text-gray-500', maxBoards: 0, count: 0 };
  const maxBoards = Math.max.apply(null, ztb.map(s => s.boards));
  const count = ztb.length;
  let label = '情绪一般', cls = 'text-gray-500';
  if (maxBoards >= 8 && count >= 40) { label = '情绪高潮'; cls = 'text-rose-600'; }
  else if (maxBoards >= 5 && count >= 25) { label = '情绪发酵'; cls = 'text-rose-500'; }
  else if (maxBoards >= 4 && count >= 15) { label = '情绪回暖'; cls = 'text-emerald-600'; }
  else if (maxBoards <= 2 && count <= 10) { label = '情绪冰点'; cls = 'text-blue-600'; }
  return { label, cls, maxBoards, count };
}

/* ============ 情绪：主升版（lbe.js:303-334，含梯队断层） ============ */
function getSentimentLBE(ztb) {
  if (!ztb || !ztb.length) {
    return { label: '数据不足', cls: 'text-gray-500', maxBoards: 0, count: 0, echelonHealth: '数据不足', positionCoeff: 0 };
  }
  const maxBoards = Math.max.apply(null, ztb.map(s => s.boards || 0));
  const count = ztb.length;
  let label = '情绪一般', cls = 'text-gray-500';
  if (maxBoards >= 8 && count >= 40) { label = '情绪高潮'; cls = 'text-rose-600'; }
  else if (maxBoards >= 5 && count >= 25) { label = '情绪发酵'; cls = 'text-rose-500'; }
  else if (maxBoards >= 4 && count >= 15) { label = '情绪回暖'; cls = 'text-emerald-600'; }
  else if (maxBoards <= 2 && count <= 10) { label = '情绪冰点'; cls = 'text-blue-600'; }

  const boardCounts = {};
  ztb.forEach(s => { boardCounts[s.boards] = (boardCounts[s.boards] || 0) + 1; });
  const boardHeights = Object.keys(boardCounts).map(Number).sort((a, b) => b - a);
  const secondBoard = boardHeights[1] || 0;
  const heightGap = maxBoards - secondBoard;

  let echelonHealth = '正常', positionCoeff = 1.0;
  if (maxBoards <= 2 && count <= 10) { echelonHealth = '情绪退潮'; positionCoeff = 0.5; }
  else if (heightGap >= 2) { echelonHealth = '梯队断层'; positionCoeff = 0.7; }

  return { label, cls, maxBoards, count, echelonHealth, positionCoeff, boardCounts };
}

/* ============ 封板质量（lbe.js:105-127 / lianban.js:50-71，两处一致） ============ */
function sealQualityScore(fst, lst) {
  let score = 50.0;
  if (fst) {
    const t = sealMinutes(fst);
    if (t <= 565) score += 30;
    else if (t <= 600) score += 25;
    else if (t <= 660) score += 18;
    else if (t <= 780) score += 10;
    else score += 2;
  }
  if (fst && lst) {
    const gap = sealMinutes(lst) - sealMinutes(fst);
    if (gap <= 5) score += 15;
    else if (gap <= 30) score += 8;
    else if (gap <= 120) score += 0;
    else score -= 15;
  }
  return Math.max(0, Math.min(100, score));
}

/* ============ 擒龙 9 维评分（app.js:8844-8933） ============ */
function scoreDragonQL(s, topIndustries, industryZtbCount, sentiment, isIndustryLeader) {
  let score = 0;
  const cycle = (sentiment && sentiment.label) || '情绪一般';
  const industryCount = (s.industry && industryZtbCount && industryZtbCount[s.industry]) || 0;

  // 1 连板高度
  if (s.boards >= 5) score += 22;
  else if (s.boards === 4) score += 20;
  else if (s.boards === 3) score += 18;
  else if (s.boards === 2) score += 20;
  else score += 10;

  // 2 涨停类型
  if (s.ztType === '换手板') score += 22;
  else if (s.ztType === '炸板回封') score += 16;
  else if (s.ztType === '一字板') {
    if (s.boards >= 2) score -= 18; else score -= 5;
  }

  // 3 封板时间
  if (s.ztType !== '一字板' && s.firstSeal) {
    const minutes = sealMinutes(s.firstSeal);
    if (minutes <= 569) score += 16;
    else if (minutes <= 605) score += 13;
    else if (minutes <= 630) score += 8;
    else if (minutes <= 660) score += 3;
    else if (minutes >= 870) score -= 8;
  }

  // 4 量价健康度
  const hs = s.turnoverRate || 0;
  const turnover = s.turnover || 0;
  if (hs > 0) {
    if (hs >= 5 && hs <= 20) score += 10;
    else if (hs >= 3 && hs < 5) score += 4;
    else if (hs > 25 && hs <= 40) score -= 5;
    else if (hs > 40) score -= 12;
  }
  if (turnover >= 1e8 && turnover < 5e8) score += 5;
  else if (turnover >= 5e8 && turnover < 2e9) score += 10;
  else if (turnover >= 2e9 && turnover < 5e9) score += 6;
  else if (turnover >= 5e9) score -= 3;
  else if (turnover > 0 && turnover < 5e7) score -= 3;

  // 5 主力净流入
  if (s.fund >= 5e8) score += 8;
  else if (s.fund >= 1e8) score += 5;
  else if (s.fund < 0) score -= 8;

  // 6 流通市值 + 股价
  const cap = s.marketCap || 0;
  if (cap > 0) {
    if (cap <= 2.5e9) score += 8;
    else if (cap <= 8e9) score += 5;
    else if (cap <= 25e9) score += 2;
    else if (cap > 100e9) score -= 8;
  }
  if (s.price > 0 && s.price <= 15) score += 3;

  // 7 板块强度 + 前排/跟风
  if (industryCount >= 8) score += 14;
  else if (industryCount >= 4) score += 10;
  else if (industryCount >= 2) score += 5;
  if (isIndustryLeader) score += 6;
  if (industryCount >= 3 && s.ztType !== '一字板' && s.firstSeal) {
    if (sealMinutes(s.firstSeal) >= 600) score -= 5;
  }

  // 8 炸板次数
  if (s.zbc === 0) score += 4;
  else if (s.zbc <= 2) score += 0;
  else score -= 10;

  // 9 情绪周期修正
  if (cycle === '情绪高潮') {
    if (s.boards === 3) score -= 12;
    if (s.boards === 2) score -= 18;
    if (s.boards === 1) score -= 6;
  } else if (cycle === '情绪冰点') {
    if (s.boards >= 4) score -= 25;
    if (s.ztType === '一字板') score -= 10;
  }

  return Math.max(0, Math.round(score));
}

/* ============ 主升 8 类前置过滤（lbe.js:176-204） ============ */
function preFilterLBE(poolItem) {
  const code = poolItem.code, name = poolItem.name;
  const sealMin = sealMinutes(poolItem.firstSeal);
  const turnoverRate = poolItem.turnoverRate || 0;
  const marketCap = poolItem.marketCap || 0;
  const zbc = poolItem.zbc || 0;
  const boards = poolItem.boards || 0;
  const ztType = poolItem.ztType || '';

  if (name.includes('ST') || name.includes('*ST')) return false;            // 1
  if (code.startsWith('688') || code.startsWith('300')) return false;       // 2
  if (sealMin >= LBE.TAIL_SEAL_MINUTE) return false;                        // 3
  if (turnoverRate > LBE.DEAD_TURNOVER_THRESHOLD) return false;             // 4
  if (marketCap > 0 && (marketCap < LBE.MIN_MARKET_CAP || marketCap > LBE.MAX_MARKET_CAP)) return false; // 5
  if (boards >= 2 && ztType === '一字板') return false;                     // 6
  if (zbc > LBE.MAX_OPEN_COUNT) return false;                               // 7
  return true;                                                              // 8(新股) 在快照阶段用K线长度判
}

/* ============ 主升 9 维评分（lbe.js:208-299）⚠️权重异于擒龙版 ============ */
function scoreDragonLBE(s, topIndustries, industryZtbCount, sentiment, isIndustryLeader) {
  let score = 0;
  const cycle = (sentiment && sentiment.label) || '情绪一般';
  const industryCount = (s.industry && industryZtbCount && industryZtbCount[s.industry]) || 0;

  // 1 连板高度
  if (s.boards >= 5) score += 18;
  else if (s.boards === 4) score += 16;
  else if (s.boards === 3) score += 18;
  else if (s.boards === 2) score += 20;
  else score += 10;

  // 2 涨停类型
  if (s.ztType === '换手板') score += 22;
  else if (s.ztType === '炸板回封') score += 16;
  else if (s.ztType === '一字板') {
    if (s.boards >= 2) score -= 20; else score -= 5;
  }

  // 3 封板时间
  if (s.ztType !== '一字板' && s.firstSeal) {
    const minutes = sealMinutes(s.firstSeal);
    if (minutes <= 569) score += 16;
    else if (minutes <= 605) score += 13;
    else if (minutes <= 630) score += 8;
    else if (minutes <= 660) score += 3;
    else if (minutes >= LBE.TAIL_SEAL_MINUTE) score -= 10;
  }

  // 4 量价健康度
  const hs = s.turnoverRate || 0;
  const turnover = s.turnover || 0;
  if (hs > 0) {
    if (hs >= 5 && hs <= 20) score += 10;
    else if (hs >= 3 && hs < 5) score += 4;
    else if (hs > 25 && hs <= 40) score -= 5;
    else if (hs > 40) score -= 12;
  }
  if (turnover >= 1e8 && turnover < 5e8) score += 5;
  else if (turnover >= 5e8 && turnover < 2e9) score += 10;
  else if (turnover >= 2e9 && turnover < 5e9) score += 6;
  else if (turnover >= 5e9) score -= 3;
  else if (turnover > 0 && turnover < 5e7) score -= 3;

  // 5 主力净流入
  if (s.fund >= 5e8) score += 8;
  else if (s.fund >= 1e8) score += 5;
  else if (s.fund < 0) score -= 8;

  // 6 流通市值 + 股价
  const cap = s.marketCap || 0;
  if (cap > 0) {
    if (cap <= 2.5e9) score += 8;
    else if (cap <= 8e9) score += 5;
    else if (cap <= 25e9) score += 2;
    else if (cap > 100e9) score -= 8;
  }
  if (s.price > 0 && s.price <= 15) score += 3;

  // 7 板块强度 + 前排/跟风
  if (industryCount >= 8) score += 14;
  else if (industryCount >= 4) score += 10;
  else if (industryCount >= 2) score += 5;
  if (isIndustryLeader) score += 6;
  if (industryCount >= 3 && s.ztType !== '一字板' && s.firstSeal) {
    if (sealMinutes(s.firstSeal) >= 600) score -= 5;
  }

  // 8 炸板次数
  if (s.zbc === 0) score += 4;
  else if (s.zbc <= 2) score += 0;
  else score -= 10;

  // 9 情绪周期 + 梯队断层
  if (cycle === '情绪高潮') {
    if (s.boards === 3) score -= 12;
    if (s.boards === 2) score -= 18;
    if (s.boards === 1) score -= 6;
  } else if (cycle === '情绪冰点') {
    if (s.boards >= 4) score -= 25;
    if (s.ztType === '一字板') score -= 10;
  }
  if (sentiment && sentiment.echelonHealth === '梯队断层') {
    if (s.boards === 3) score -= 12;
    if (s.boards === 2) score -= 18;
    if (s.boards === 1) score -= 6;
    if (!isIndustryLeader) score -= 5;
  }

  return Math.max(0, Math.round(score));
}

/* ============ 板块统计 + 板块得分（lianban.js:172-198 / lbe.js:339-350） ============ */
function buildSectorStats(pool) {
  const stats = {};
  pool.forEach(p => {
    const ind = p.industry || '其他';
    if (!stats[ind]) stats[ind] = { sector_name: ind, limit_up_count: 0, max_consecutive: 0 };
    stats[ind].limit_up_count += 1;
    stats[ind].max_consecutive = Math.max(stats[ind].max_consecutive, p.boards || 0);
  });
  const arr = Object.values(stats).sort((a, b) => b.limit_up_count - a.limit_up_count || b.max_consecutive - a.max_consecutive);
  arr.forEach((s, i) => s.rank = i + 1);
  return arr;
}
function applySectorScore(snap, sectorArr) {
  const total = Math.max(sectorArr.length, 1);
  const row = (sectorArr || []).find(x => x.sector_name === snap.industry);
  if (!row) { snap.sector_rank = total; snap.sector_limit_up_count = 0; snap.sector_max_consecutive = 0; snap.sector_score = 0.0; return snap; }
  const rank = row.rank, luc = row.limit_up_count, mc = row.max_consecutive;
  const sr = (1 - rank / total) * 40;
  const sh = Math.min(luc / P.sector_heat_fullmark, 1.0) * 40;
  const sh2 = Math.min(mc / 5, 1.0) * 20;
  snap.sector_rank = rank; snap.sector_limit_up_count = luc; snap.sector_max_consecutive = mc;
  snap.sector_score = Math.round((sr + sh + sh2) * 100) / 100;
  return snap;
}

/* ============ LL 五维综合评分（lianban.js:201-235） ============ */
function compositeScoreLL(s) {
  const vr = s.volume_ratio;
  let sv;
  if (vr < 1.5) sv = 0;
  else if (vr <= 3.0) sv = (vr - 1.5) / 1.5 * 0.9;
  else if (vr <= 6.0) sv = 0.9 + (vr - 3.0) / 3.0 * 0.1;
  else if (vr <= 10.0) sv = 1.0 - (vr - 6.0) / 4.0 * 0.2;
  else sv = 0.8 - Math.min((vr - 10.0) / 20.0, 0.4);
  const scoreVolume = Math.max(0, sv) * P.score_volume_weight;

  const oc = s.open_count;
  let sb;
  if (oc === 1 || oc === 2) sb = 1.0;
  else if (oc === 3) sb = 0.75;
  else if (oc === 4) sb = 0.4;
  else if (oc === 5) sb = 0.2;
  else if (oc === 6 || oc === 7) sb = 0.1;
  else sb = 0.05;
  const scoreBroken = sb * P.score_broken_weight;

  const scoreSector = Math.min(s.sector_score / 100, 1.0) * P.score_sector_weight;

  const cd = s.consecutive_days;
  let sh;
  if (cd >= 2 && cd <= 3) sh = 1.0;
  else if (cd === 4) sh = 0.75;
  else if (cd >= 5) sh = 0.5;
  else sh = 0;
  const scoreHeight = sh * P.score_height_weight;

  const sealQ = sealQualityScore(s.first_seal_time, s.last_seal_time);
  const scoreSeal = (sealQ / 100.0) * P.score_seal_weight;

  return Math.round((scoreVolume + scoreBroken + scoreSector + scoreHeight + scoreSeal) * 100) / 100;
}

/* ============ 九二：情绪周期判定 + 龙头选择（92zhanfa.js:29-32 / 284-318） ============ */
function inR(v, r) { return v >= r[0] && v <= r[1]; }
/* zt=涨停家数, dt=跌停家数, boards=市场高度, yd=昨日涨停溢价(历史不可得→传 null 跳过) */
function zfEmotionPeriod(zt, dt, boards) {
  let best = null, bestC = -1;
  Object.keys(ZF_THRESHOLDS).forEach(name => {
    const t = ZF_THRESHOLDS[name];
    let c = 0;
    if (inR(zt, t.zt)) c++;
    if (inR(dt, t.dt)) c++;
    if (inR(boards, t.boards)) c++;
    if (c > bestC) { bestC = c; best = name; }
  });
  return { period: best || '退潮期', matched: bestC };
}
/* 龙头选择：leaders(≥4板) / 板块龙头(≥3板) + 补涨(首板·2板) / 首板潮 */
function zfSelect(list) {
  const leaders = list.filter(z => (z.boards || 0) >= 4)
    .sort((a, b) => (b.boards || 0) - (a.boards || 0));
  const leadByInd = {};
  list.forEach(z => {
    const ind = z.industry || '其他';
    if (!leadByInd[ind] || (z.boards || 0) > (leadByInd[ind].boards || 0)) leadByInd[ind] = z;
  });
  const relays = [];
  Object.keys(leadByInd).forEach(ind => {
    const lead = leadByInd[ind];
    if ((lead.boards || 0) < 3) return;
    list.forEach(z => {
      if ((z.industry || '其他') === ind && (z.boards || 0) <= 2) relays.push(z);
    });
  });
  const firstBoards = list.filter(z => (z.boards || 0) <= 1);
  return { leaders, leadByInd, relays, firstBoards };
}

module.exports = {
  LBE, P, ZF_THRESHOLDS,
  sealMinutes, tsToSealStr, parseBoards, deriveTurnover, clamp,
  mapThsRecord,
  getDragonSentiment, getSentimentLBE, sealQualityScore,
  scoreDragonQL, scoreDragonLBE, preFilterLBE,
  buildSectorStats, applySectorScore, compositeScoreLL,
  zfEmotionPeriod, zfSelect,
};
