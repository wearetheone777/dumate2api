// src/account-region.js - 通道账号的「国内 / 国际」归属（单一来源）
//
// 请求日志列表、会话分组、用量统计三处都要按区域过滤。判据不是直接信
// 日志行上的 region 字段：2026-11-03 有一段埋点 bug 把国内账号的行写成了
// intl，行内字段不是权威。**账号库里的区域才是**，查不到才回落行内字段。
//
// 三处各写一份的区域归一化与纠偏逻辑已经在 2026-12 前漂移过（TRAE 用
// cn|intl，Qoder/WorkBuddy 用 cn|global，别名 intl），收敛到这一个文件。
const STORES = {
  traework: () => require('./traework/auth'),
  qoder: () => require('./qoder/auth'),
  workbuddy: () => require('./workbuddy/auth'),
};

/** 该通道有没有「国内 / 国际」两套账号（搭子、千问是纯国内产品） */
function hasRegion(ch) {
  return Object.prototype.hasOwnProperty.call(STORES, ch);
}

/** 账号记录 → 归一化区域（'cn' | 'intl'） */
function regionOfAccount(ch, a) {
  const r = String((a && a.region) || '').toLowerCase();
  if (ch === 'traework') return r === 'intl' ? 'intl' : 'cn';
  return r === 'global' || r === 'intl' ? 'intl' : 'cn';
}

/** 「账号名 → 区域」映射；无区域概念 / 账号库读不到时回 null（不猜） */
function accountRegionMap(ch, region) {
  if (!region || !hasRegion(ch)) return null;
  try {
    const out = new Map();
    for (const a of STORES[ch]().list()) {
      const name = a.nickname || a.uid || `账号 ${a.id}`;
      if (name) out.set(name, regionOfAccount(ch, a));
    }
    return out.size ? out : null;
  } catch (e) {
    return null;
  }
}

/**
 * 日志行是否属于指定区域。
 * - 「国内」包含 region 缺失的历史行；「国际」只看明确 intl 的行
 * - 账号库能查到就以它为准（纠埋点脏数据），查不到才看行内字段
 * - 无区域概念的通道恒为 true（调用方不要给它们传 region）
 */
function rowInRegion(ch, region, row, map) {
  if (!region || !hasRegion(ch)) return true;
  const fromAccount = map && row && row.account ? map.get(row.account) : undefined;
  const reg = fromAccount || (row && row.region === 'intl' ? 'intl' : 'cn');
  return reg === region;
}

module.exports = { hasRegion, regionOfAccount, accountRegionMap, rowInRegion };