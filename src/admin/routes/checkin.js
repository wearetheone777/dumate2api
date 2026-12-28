// src/admin/routes/checkin.js - 签到详情（按月 / 按年）
//
// 回答「某年某月，哪些账号在哪几天签到了」。各通道各有各的账，这里合并成
// 同一个形状：
//   - 本地签到账本（src/checkin-ledger.js）：主口径，只记「签成了」
//   - 搭子 activity.jsonl：历史比账本长，补它
//   - 搭子上游 sign_in_days：**当月**的权威数据（跨月就查不到）
//   - Qoder qoder-grants.jsonl：签到领取的积分批次（含领取时刻）
//   - 各账号的 lastCheckin：兜底，只补最后一天
//
// **千问办公没有签到体系**（积分由服务端按天自动发放），所以这条接口
// 对它直接 400，前端也不渲染这个卡片。
//
// **WorkBuddy 2026-11-08 接入**：账本由 `workbuddy/autocheckin.js` 写
// （channel='workbuddy'，只记「签成了」）。上游**不提供签到历史**，所以这个
// 通道只有本地账本 + lastCheckin 两个来源，`note` 如实说明覆盖起点。
// 国际版没有签到接口——但接口不为此 400：账号仍会列出来（用户要看「这个号
// 从来没签过」而不是「页面报错」），由 `unsupportedCheckin` 字段交代。
const accounts = require('../../accounts');
const records = require('../../records');
const ledger = require('../../checkin-ledger');
const { sendJSON } = require('../router');
const { safeDecode } = require('../qs');

const CHANNELS = ['dumate', 'traework', 'qoder', 'workbuddy'];

function pad(n) { return String(n).padStart(2, '0'); }
function daysInMonth(y, m) { return new Date(y, m, 0).getDate(); }
function intIn(v, min, max, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < min || n > max) return dflt;
  return n;
}
function q(req, k) {
  const m = String(req.url || '').match(new RegExp(`[?&]${k}=([^&]*)`));
  return m ? safeDecode(m[1]) : '';
}

/** 原始账号列表（带 cookie / lastCheckin，各通道字段不同） */
function rawAccounts(channel) {
  if (channel === 'dumate') {
    return accounts.load().accounts.filter((a) => a.enabled !== false);
  }
  if (channel === 'traework') {
    return require('../../traework/auth').load().accounts.filter((a) => a.enabled !== false);
  }
  if (channel === 'workbuddy') {
    return require('../../workbuddy/auth').load().accounts.filter((a) => a.enabled !== false);
  }
  return require('../../qoder/auth').load().accounts.filter((a) => a.enabled !== false);
}

function nameOf(channel, a) {
  if (channel === 'dumate') return accounts.displayName(a);
  return a.nickname || a.uid || `账号 ${a.id}`;
}

function lastCheckinOf(channel, a) {
  if (channel === 'dumate') {
    // 双端签到（2026-12-29 P45）：任一端最近签过的时间都算，取较晚者
    const ends = a.checkin && a.checkin.ends;
    const cands = [
      a.checkin && a.checkin.last_at,
      ends && ends.web && ends.web.last_at,
      ends && ends.pc && ends.pc.last_at,
    ].filter((t) => Number.isFinite(t) && t > 0);
    return cands.length ? Math.max(...cands) : null;
  }
  return a.lastCheckin || null;
}

const routes = [
  {
    method: 'GET',
    path: '/detail',
    handler: async ({ res, req }) => {
      const channel = q(req, 'channel') || 'dumate';
      if (!CHANNELS.includes(channel)) {
        return sendJSON(res, 400, {
          error: '千问办公没有签到体系：积分由服务端按天自动发放，没有签到或领取接口',
        });
      }

      const now = new Date();
      const year = intIn(q(req, 'year'), 2000, 2100, now.getFullYear());
      const month = intIn(q(req, 'month'), 1, 12, now.getMonth() + 1);
      const regionQ = (q(req, 'region') || '').toLowerCase();
      // 术语归一（与 server.js onAccount 同判法）：账号库存的词不统一——
      // TRAE 存 'intl'，Qoder/WorkBuddy 存 'global'，两种都要认成国际；
      // 其余（含缺省）一律按国内
      const wantRegion = regionQ === 'intl' || regionQ === 'global' ? 'intl'
        : regionQ === 'cn' ? 'cn' : '';
      const today = ledger.dayOf(now.getTime());
      const yearFrom = `${year}-01-01`;
      const yearTo = `${year}-12-31`;
      const monthFrom = `${year}-${pad(month)}-01`;
      const monthTo = `${year}-${pad(month)}-${pad(daysInMonth(year, month))}`;

      const raw = rawAccounts(channel).filter((a) => {
        // 区域过滤（TRAE / WorkBuddy / Qoder 有国内、国际两套独立账号）：
        // 国际版视图传 region=intl 时不能把国内账号的日历混进来——那是
        // 另一套账号的签到记录，混排会读成「同一个号在国内签了」（实测
        // TRAE 国际版视图同时列出两区 5 个账号）。不传 = 不过滤（搭子等
        // 纯国内通道无区域概念）。
        if (!wantRegion) return true;
        if (channel !== 'traework' && channel !== 'workbuddy' && channel !== 'qoder') return true;
        const reg = /^(global|intl)$/.test(String(a.region || '').toLowerCase()) ? 'intl' : 'cn';
        return reg === wantRegion;
      });
      const byId = new Map();
      for (const a of raw) {
        byId.set(Number(a.id), {
          id: a.id,
          name: nameOf(channel, a),
          lastCheckin: lastCheckinOf(channel, a),
          days: {},
        });
      }

      // 合并一条「这天签过」。同一天多来源时保留第一条的 source，
      // 但**积分取第一个非空值**——上游回填的没有金额，领取账本才有。
      //
      // 双端签到（2026-12-29 P45）：同一天可能**两端各一行**（web + pc），
      // 积分是两端差额之和。用「天 → 端 → 金额」的累加器：同端多来源只取
      // 第一个非空值（账本 + 流水不会把同一端算两遍），跨端才相加
      // （否则第二端的差额会被第一端盖掉，读成「只签了一端」）。
      // 累加器是本次请求内的局部 Map，不挂到返回对象上（否则泄漏到接口）。
      const dayAcc = new Map();
      const add = (accountId, day, info) => {
        const row = byId.get(Number(accountId));
        if (!row || !day || !/^\d{4}-\d{2}-\d{2}$/.test(String(day))) return;
        if (day < yearFrom || day > yearTo) return;
        const end = info.end || '';
        const k = `${Number(accountId)}|${day}`;
        let acc = dayAcc.get(k);
        if (!acc) { acc = { ends: new Map(), source: info.source, at: info.at || null }; dayAcc.set(k, acc); }
        if (info.credits != null && !acc.ends.has(end)) acc.ends.set(end, info.credits);
        if (!acc.at && info.at) acc.at = info.at;
        // 上游 sign_in_days 是权威口径：同一天先被本地记录命中时，
        // 仍然把来源升级成 upstream（提示语与界面据此标注）
        if (info.source === 'upstream') acc.source = 'upstream';
        const vals = [...acc.ends.values()];
        row.days[day] = {
          source: acc.source,
          credits: vals.length ? vals.reduce((a, b) => a + b, 0) : null,
          at: acc.at,
        };
      };

      // 1) 本地签到账本（主口径）
      //    历史行（本功能上线前写的）没有 end——搭子当时的签到只有网页端，
      //    所以历史行按 'web' 计。若按空串计，它会与同日的新流水（end='web'）
      //    被当成两个端而把积分加两遍（历史日跨端误累加）。
      for (const r of ledger.rowsInRange({ channel, fromDay: yearFrom, toDay: yearTo })) {
        add(r.account_id, r.day, {
          source: r.source || 'ledger',
          credits: r.credits == null ? null : r.credits,
          at: r.at || null,
          end: r.end || (channel === 'dumate' ? 'web' : ''),
        });
      }

      // 2) 搭子的操作流水：账本上线前的历史只能靠它。只认 ok 的签到
      //    （流水里也有失败尝试，那些不是「签到了」）。
      //    双端签到（2026-12-29 P45）：流水带 web/pc 两端结果时各记一行
      //    （积分取各自 points）；老流水（只有 points_delta）按网页端记。
      if (channel === 'dumate') {
        const yearStartMs = new Date(`${yearFrom}T00:00:00`).getTime();
        const { rows } = records.read({ limit: 0, type: 'checkin', since: yearStartMs });
        for (const r of rows) {
          if (!r.ok) continue;
          const day = ledger.dayOf(r.ts);
          const rows2 = [];
          if (r.web) rows2.push({ end: 'web', points: r.web.points });
          if (r.pc) rows2.push({ end: 'pc', points: r.pc.points });
          if (!rows2.length) rows2.push({ end: 'web', points: r.points_delta });
          for (const e of rows2) {
            add(r.account_id, day, {
              source: 'record',
              credits: e.points == null ? null : e.points,
              at: r.ts,
              end: e.end,
            });
          }
        }
      }

      // 3) Qoder 的领取账本：签到领到的积分批次自带领取时刻
      if (channel === 'qoder') {
        for (const g of require('../../qoder/grants').readAll()) {
          const t = Number(g.grantedAt) || Date.parse(g.grantedAt);
          if (!Number.isFinite(t) || t <= 0) continue;
          add(g.accountId, ledger.dayOf(t), {
            source: 'grant',
            credits: g.amount == null ? null : g.amount,
            at: t,
          });
        }
      }

      // 4) 各账号的 lastCheckin：兜底补最后一天（老数据只有这个）
      for (const a of raw) {
        const t = lastCheckinOf(channel, a);
        if (!t) continue;
        add(a.id, ledger.dayOf(t), { source: 'account', credits: null, at: t });
      }

      // 5) 搭子当月直接问上游（权威），并**回填本地账本**——
      //    上游只给当月，过了这个月就再也查不到了，不回填等于每个月都丢历史。
      let upstream = null;
      if (channel === 'dumate' && year === now.getFullYear() && month === now.getMonth() + 1) {
        const web = require('../../dumate-web');
        upstream = { ok: 0, failed: 0, errors: [] };
        const backfill = [];
        // 并发上限（审计 2026-12-28，#98）：原先全量 Promise.all 打上游。
        const { mapLimit } = require('./bulk');
        await mapLimit(raw, 5, async (a) => {
          try {
            // 出站代理（E 包收口补点）：配置非法走 catch 记失败，不直连
            const info = await web.api.loginBonusInfo(a.cookie, { agent: web.agentFor(a) });
            if (!info.ok) {
              upstream.failed += 1;
              upstream.errors.push({ id: a.id, error: info.error || '查询失败' });
              return;
            }
            upstream.ok += 1;
            for (const d of (info.sign_in_days || [])) {
              const day = String(d);
              if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
              add(a.id, day, { source: 'upstream', credits: null, at: null, end: 'upstream' });
              backfill.push({
                channel, account_id: a.id, account: nameOf(channel, a),
                day, at: new Date(`${day}T12:00:00`).getTime(), source: 'upstream', end: 'upstream',
              });
            }
          } catch (e) {
            upstream.failed += 1;
            upstream.errors.push({ id: a.id, error: e.message });
          }
        });
        ledger.appendMany(backfill);
      }

      // 6) 按年汇总：每个月有几天「有人签过」、合计多少个账号·天
      const months = [];
      for (let m = 1; m <= 12; m++) {
        const prefix = `${year}-${pad(m)}-`;
        const days = new Set();
        let accountDays = 0;
        for (const row of byId.values()) {
          for (const d of Object.keys(row.days)) {
            if (!d.startsWith(prefix)) continue;
            accountDays += 1;
            days.add(d);
          }
        }
        months.push({ month: m, days: days.size, accountDays, hasData: accountDays > 0 });
      }

      const accountsOut = [...byId.values()].map((a) => {
        // 同名遮蔽会 TDZ（Cannot access 'raw' before initialization）：
        // 外层已有 const raw = rawAccounts(channel)，这里必须换名
        const rawRow = raw.find((x) => Number(x.id) === Number(a.id));
        // WorkBuddy 国际版没有签到接口（上游明确不支持）：**账号照列**，
        // 但标出来，界面显示「不支持」而不是让人以为「这号一直没签」。
        const wbc = require('../../workbuddy/constants');
        const unsupportedCheckin = channel === 'workbuddy'
          && wbc.normalizeRegion(rawRow && rawRow.region) === 'global';
        return {
          ...a,
          daysInMonth: Object.keys(a.days).filter((d) => d >= monthFrom && d <= monthTo).length,
          checkedToday: !!a.days[today],
          unsupportedCheckin,
          region: channel === 'workbuddy' ? wbc.normalizeRegion(rawRow && rawRow.region) : undefined,
        };
      });

      // 7) 覆盖范围：如实说清「本地从哪天开始有记录」，否则「账本里没有」
      //    会被读成「那天没签到」。
      const cov = ledger.coverage({ channel });
      let since = cov.since;
      // 账号 lastCheckin 也是历史数据点（TRAE 只有它），不能漏进覆盖范围
      for (const row of byId.values()) {
        for (const d of Object.keys(row.days)) {
          if (!since || d < since) since = d;
        }
      }
      if (channel === 'dumate') {
        const { rows } = records.read({ limit: 0, type: 'checkin' });
        for (const r of rows) {
          if (!r.ok) continue;
          const d = ledger.dayOf(r.ts);
          if (!since || d < since) since = d;
        }
      }
      if (channel === 'qoder') {
        for (const g of require('../../qoder/grants').readAll()) {
          const t = Number(g.grantedAt) || Date.parse(g.grantedAt);
          if (!Number.isFinite(t) || t <= 0) continue;
          const d = ledger.dayOf(t);
          if (!since || d < since) since = d;
        }
      }

      const note = channel === 'dumate'
        ? '当月已签日来自上游 sign_in_days（权威）；历史月份来自本地记录。'
          + '签到为双端（网页端 + PC 端，各自独立可各领一次，2026-12-29 P45），'
          + '本地账本自 ' + (cov.since || '（暂无）') + ' 起按端记录。'
        : channel === 'qoder'
          ? 'Qoder 上游不提供签到历史；这里合并本地签到账本与积分领取账本'
            + '（领取额，不是剩余额），自 ' + (cov.since || '（暂无）') + ' 起记录。'
          : channel === 'workbuddy'
            ? 'WorkBuddy 上游不提供签到历史；这里的数据来自本地签到账本（由自动/手动'
              + '签到写入，只记「签成了」），自 ' + (cov.since || '（暂无）') + ' 起记录。'
              + '国际版没有签到接口，该区域账号标为「不支持」。'
            : 'TRAE 上游不提供签到历史；这里的数据来自本地签到账本，'
              + '自 ' + (cov.since || '（暂无）') + ' 起记录。';

      return sendJSON(res, 200, {
        channel,
        year,
        month,
        today,
        accounts: accountsOut,
        months,
        coverage: { since: since || null, ledgerSince: cov.since || null },
        upstream,
        note,
      });
    },
  },
];

module.exports = { routes };
