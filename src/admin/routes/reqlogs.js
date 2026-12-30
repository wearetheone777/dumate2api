// src/admin/routes/reqlogs.js - 请求日志（网关每条转发的原始记录）
//
// 数据源是 data/requests.jsonl（reqlog.record 落盘），一条请求一行：
// 时间、路径、模型（原始/映射后）、状态码、耗时、首字延迟、token、
// 来源 IP、UA、密钥、错误。
//
// 注意与用量统计（usage.js）的分工：那边做聚合（按模型/按天/按密钥），
// 这边只做逐条明细与单条详情——聚合看趋势，明细查个案，互不替代。
const reqlog = require('../../reqlog');
const path = require('path');
const pointsCursor = require('../../points-cursor');
const accounts = require('../../accounts');
const web = require('../../dumate-web');
const { belongs } = require('../../channels');
// 区域归属与埋点脏数据纠偏的单一来源（用量统计 / 会话分组共用）
const { accountRegionMap, rowInRegion } = require('../../account-region');
const { sendJSON } = require('../router');
// P26-1：P25-3 定下的「坏值视同未给」解码口径，实现收口到共享模块
const { decodeParam } = require('../qs');

function clampInt(raw, def, min, max) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/**
 * 给千问通道的行附上积分消耗明细。
 *
 * 搭子靠余额游标（points-cursor）算扣费，千问的余额在另一个池子里
 * （qwenwork.cn/user/wallets），所以是两套。这里按 **req_id** 精确配对——
 * 归因要等 1.5s 结算，ts 必然晚于埋点，靠时间猜会把同秒内的请求串账。
 *
 * 分不清「免费 / 付费」时如实留空，而不是归到默认池：
 * 并发请求的差值里可能混了别人的消耗（capture 已标 concurrent）。
 */
function attachQwCredits(rows) {
  const credits = require('../../qwenwork/credits');
  const idx = credits.indexByReqId();
  return rows.map((r) => {
    if (r.channel !== 'qwenwork') return r;
    const c = idx.get(r.req_id);
    if (!c) return r; // 还没结算完 / 采集失败：字段缺省，界面显示「—」
    return {
      ...r,
      // **不再带 qw_free / qw_paid / qw_pool**（2026-11-02）：上游已停止发放
      // 每日免费额度，新记录 free 恒 0、pool 恒 paid，界面按这两列展示只会
      // 显示一排零和同一个标签。历史行里的字段仍在账本里（那是当时的真数据），
      // 只是不再通过接口透出。
      qw_total: c.total,
      // 消耗口径（P61 ⑧-b）：'turn' = 上游逐轮账单明细接口的实测值（**精确**，
      // 只有 MaaS 链路有），缺省 = 余额差值（应用链路）。免费档/未结算的行没有。
      qw_source: c.source || null,
      // 上游账单原值：带符号、0.0001 精度（turn 口径才有），便于核对
      qw_turn_amount: c.transaction_amount != null ? c.transaction_amount : null,
      // 与相邻请求并发时差值可能含别人消耗，界面要标出来
      qw_concurrent: !!c.concurrent,
      // 请求结束后的余额快照，便于核对
      qw_balance: c.balance || null,
      // 消耗了哪个千问账号。多账号下这就是「这次请求花的谁的钱」——
      // 由 provider 在选号后写进归因记录，与「池里的第一个」不是一回事
      qw_account: c.account || null,
    };
  });
}

/**
 * 给 TRAE Work 通道的行附上真实消耗与**实际使用的账号**。
 *
 * 与千问同理按 req_id 配对（归因要等额度接口返回，ts 必然晚于埋点）。
 * 差别在于 TRAE 是多账号，所以每条都带上是哪个账号花的——
 * 「哪个账号消耗了多少」正是这条通道最要紧的信息。
 */
function attachTwCredits(rows) {
  const credits = require('../../traework/credits');
  return credits.attachCosts(rows);
}

/**
 * 给 Qoder 通道的行附上真实消耗与**实际使用的账号**。
 *
 * 与千问/TRAE 同样按 req_id 配对，但**不做游标差值**：Qoder 的 usage 直接
 * 返回本条请求的 credits，是三条直连通道里唯一能精确归因单条请求的。
 * 所以每条独立有值（首条也有），也不标并发。
 */
function attachQoderCredits(rows) {
  return require('../../qoder/credits').attachCosts(rows);
}

/**
 * 给 Qoder 通道的行附上三段积分拆分（hub v1.7.22 融合）。
 * 按 token 折算「非缓存输入 / 缓存输入 / 输出」，缓存未回报时缓存段 null。
 * 其他通道的积分口径不同（套餐余额差值），不适用——行不加该字段。
 */
function attachCreditSplit(rows) {
  const { splitOf } = require('../../credit-split');
  return rows.map((r) => {
    if (r.channel !== 'qoder') return r;
    const split = splitOf(r);
    return split ? { ...r, credit_split: split } : r;
  });
}

/**
 * 摘掉直连通道行上的搭子余额游标字段。
 *
 * points-cursor 的差值来自**搭子账号**的余额，对直连通道没有意义。
 * 采集端已按通道过滤（server.js 的 logRequest），但历史数据里已经贴错了，
 * 且这里再兜一层——界面宁可显示「—」，也不要显示一个解释不通的数字。
 */
function stripDumateCursor(rows) {
  return rows.map((r) => {
    if (!r.channel || r.channel === 'dumate') return r;
    if (r.points_delta === undefined) return r;
    const { points_delta, points_exact, ...rest } = r;
    return rest;
  });
}

/**
 * 轮转归档的**实际路径**（P25-1）。
 *
 * 原实现写死反斜杠：`${reqlog.LOG_DIR}\\requests.jsonl.1`。Windows 上碰巧与磁盘一致，
 * Linux/WSL 上既不是 POSIX 正斜杠、也不是磁盘上的真实位置（reqlog 的轮转用
 * path.join(LOG_DIR, FILE + '.1')，全在 LOG_DIR 下）—— 界面于是指向一个不存在的文件。
 * 改成按主机规则拼接：展示即落位。
 *
 * @param {string} logDir 归档所在目录（生产传 reqlog.LOG_DIR）
 * @param {object} [pathMod] 只为测试注入：Windows 的拼接规则无法在 POSIX 主机上原生构造，
 *   注入 path.win32 / path.posix 才能把两种分隔符都覆盖到。调用点不传。
 */
function rotatedPathOf(logDir, pathMod = path) {
  return pathMod.join(String(logDir), `${reqlog.FILE}.1`);
}

/**
 * 查询串取值（P25-3）：解码失败返回 null（视同该参数没给）。
 *
 * 原写法在 handler 里直接 decodeURIComponent(q(k))：客户端给一个残缺编码（%zz、%）
 * 就抛 URIError: URI malformed，冒到 admin/server.js 的 catch → 500
 * {error:"internal_error"}。一个输入错误被报成服务端内部错误，响应从列表信封变成
 * 通用错误封套。分页展示端点要能照常渲染：坏值回落到缺省值。
 */
// 实现已移到 src/admin/qs.js（P26-1），语义逐字不变：缺失或坏值 → null。
const routes = [
  {
    // 分页列表。最新的在前。
    method: 'GET',
    path: '',
    handler: ({ res, req }) => {
      const q = (k) => (req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1];
      const dq = (k) => decodeParam(q(k));
      const limit = clampInt(dq('limit'), 50, 1, 500);
      const offset = clampInt(dq('offset'), 0, 0, 10_000_000);
      const days = clampInt(dq('days'), 7, 1, 90);
      const type = dq('status') || '';
      // 通道筛选：dumate / qwenwork / traework；缺省或未知值 = 全部通道
      const chRaw = dq('channel') || '';
      const ch = require('../../channels').normalize(chRaw);
      // 区域筛选（2026-11-03）：国内/国际独立视图（只对 traework/qoder/workbuddy
      // 有意义）。「国内」包含 region 缺失的历史行；「国际」只看明确 intl 的行。
      // **脏数据兜底**：修前的埋点 bug 把 245 条国内账号的行写成 intl，这里按
      // 账号名回查账号库纠偏（账号库是权威来源），否则国际视图挂着国内号流量
      const regionRaw = (dq('region') || '').toLowerCase();
      const region = regionRaw === 'cn' || regionRaw === 'intl' ? regionRaw : '';
      // 会话筛选（2026-12-16）：按粘性键精确取一条会话的全部轮次。
      // 键是 sha1 前缀（`m:<hex>`）或调用方显式键（`k:...`），不含正则元字符，
      // 但仍走全等比较而不是拼正则——用户贴进来的东西不当模式用。
      const sessionRaw = (dq('session') || '').trim().slice(0, 64);
      const regionByName = accountRegionMap(ch, region);

      // 过滤语义：all=全部；ok=仅成功（2xx/3xx）；err=仅失败（4xx/5xx/0=中断）
      // 通道语义：历史记录没有 channel 字段，归入搭子——分通道埋点上线前
      // 只有搭子一条通道，单列「未标注」会让用户切到搭子时数字凭空变小。
      const since = Date.now() - days * 86400000;
      const filter = (r) => {
        if (r.ts < since) return false;
        if (!belongs(r, ch)) return false;
        if (sessionRaw && String(r.session_key || '') !== sessionRaw) return false;
        if (!rowInRegion(ch, region, r, regionByName)) return false;
        // P21-2：499 = 客户端主动中断（client_cancelled），**不进 ok、也不进 err**。
        // 口径见 docs/LANDING-2026-12-25-P21.md：客户端取消不是网关失败，
        // 也不该把成功率算成成功；它自己一类，单独的 type=cancel 能筛出来。
        if (type === 'ok') return r.status >= 200 && r.status < 400;
        if (type === 'err') return (r.status >= 400 || r.status === 0) && r.status !== 499;
        if (type === 'cancel') return r.status === 499;
        return true;
      };

      // 一次读全量再切页（审计 P1-5d）：原实现先读一遍取页、再读一遍取
      // 全量窗口做并发判定——整文件同步 JSON.parse 两遍（2×32MB），页面
      // 负载被放大一倍。并发判定要看窗口内全量，不能只看当前页：页外的
      // 请求同样会与页内请求重叠，只看一页会把不准的差值标成准确
      const { rows: allInWindow } = reqlog.read({ limit: 0, filter });
      // 排序必须在切页**之前**作用于全窗口：前端表格列上有排序箭头，若只在
      // 当前页排序，「找最慢的一条」永远只找得到本页最慢，翻页后又换一批。
      // 允许的字段白名单（避免任意键比较）。
      const sortRaw = dq('sort') || '';
      const sort = ['ts', 'ms', 'first_token_ms', 'total_tokens', 'input_tokens', 'output_tokens'].includes(sortRaw) ? sortRaw : 'ts';
      const order = dq('order') === 'asc' ? 'asc' : 'desc';
      const sortVal = (r) => {
        const v = r[sort];
        if (sort === 'ts') return Number(v) || 0;
        return Number.isFinite(v) ? Number(v) : null; // 缺失/非数值的耗时/token：始终排最后
      };
      if (sort !== 'ts' || order !== 'desc') {
        allInWindow.sort((a, b) => {
          const x = sortVal(a);
          const y = sortVal(b);
          if (x == null && y == null) return 0;
          if (x == null) return 1;
          if (y == null) return -1;
          return order === 'asc' ? x - y : y - x;
        });
      }
      const total = allInWindow.length;
      const rows = allInWindow.slice(offset, offset + limit);
      return sendJSON(res, 200, {
        // 附上实测扣费（余额差）。没有游标的行如实留空——
        // 第一条请求没有参照点，补 0 会被读成「这条没花钱」
        // 千问/TRAE 的行另按 req_id 附各自的积分明细（三套账，见上面两个 attach）
        rows: attachCreditSplit(attachQoderCredits(attachTwCredits(attachQwCredits(
          stripDumateCursor(pointsCursor.attachCosts(rows, allInWindow)),
        )))),
        total,
        limit,
        offset,
        channel: ch,
        region: region || undefined,
        // 回显会话筛选：界面据此显示「只看会话 xxx · 取消」的可取消标记
        session: sessionRaw || undefined,
        // P24-2：容量数字由 reqlog.MAX_BYTES 派生，不抄第二遍；同时写出字节数
        // （MB 是 10^6 还是 2^20 的歧义，正是这批任务书把 32MB 读成 0MB 的由来）。
        // 提示数据源滚动：日志超上限会轮转，太老的记录可能已被移到 .1
        rotated_file: rotatedPathOf(reqlog.LOG_DIR),
        retention: reqlog.retentionOf(),
        note: `记录由网关逐条落盘，主文件最多 ${Math.round(reqlog.MAX_BYTES / (1024 * 1024))}MB（${reqlog.MAX_BYTES} 字节）；`
          + '归档 .1 可配置天数/行数上限，老记录可能已被清理。',
      });
    },
  },
  {
    // 会话分组（2026-12-16）：把同一 session_key 的轮次收成一行，回答
    // 「这条会话跑了几轮、换过几次号、有没有失败」。
    //
    // 必须注册在 '/:ts' 之前（路由锚定整串匹配，否则 'sessions' 会被当成 ts）。
    //
    // **只统计有键的行**：session_key 是 2026-12-16 才补齐到搭子路径的，历史行
    // 恒空。把空键当成「一个会话」会造出一个吞掉全部老数据的巨型桶，
    // 看起来像分组坏了。所以空键整体排除，另用 with_key/total_rows 如实说明
    // 覆盖率——用户能看出「这里只覆盖了 X% 的请求」，而不是被一个假桶骗。
    method: 'GET',
    path: '/sessions',
    handler: ({ res, req }) => {
      const q = (k) => (req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1];
      const dq = (k) => decodeParam(q(k));
      const days = clampInt(dq('days'), 7, 1, 90);
      const chRaw = dq('channel') || '';
      const ch = require('../../channels').normalize(chRaw);
      // 区域筛选：分组页与「网关请求」页必须同口径——否则同一区域视图下
      // 两个页签的总条数对不上，用户会以为日志丢了
      const regionRaw = (dq('region') || '').toLowerCase();
      const region = regionRaw === 'cn' || regionRaw === 'intl' ? regionRaw : '';
      const regionByName = accountRegionMap(ch, region);
      const since = Date.now() - days * 86400000;
      const { rows } = reqlog.read({ limit: 0 });

      const map = new Map();
      let totalRows = 0;
      let keyedRows = 0;
      for (const r of rows) {
        if (r.ts < since) continue;
        if (!belongs(r, ch)) continue;
        if (!rowInRegion(ch, region, r, regionByName)) continue;
        totalRows++;
        const key = String(r.session_key || '');
        if (!key) continue;
        keyedRows++;
        let s = map.get(key);
        if (!s) {
          s = {
            session_key: key, turns: 0, failed: 0, cancelled: 0, tokens: 0, accounts: new Set(),
            accountEvents: [], missingAccountRows: 0,
            models: new Set(), channels: new Set(), first_ts: r.ts, last_ts: r.ts,
            ms_sum: 0, ms_samples: 0,
          };
          map.set(key, s);
        }
        s.turns++;
        // P21-2：客户端取消单列（不算失败），否则「用户按了 Esc」会把失败率拉高
        if (r.status === 499) s.cancelled++;
        else if (r.status >= 400 || r.status === 0) s.failed++;
        s.tokens += r.total_tokens || 0;
        s.ms_sum += r.ms || 0;
        if (r.ms) s.ms_samples++;
        if (r.account) {
          s.accounts.add(r.account);
          // seq 记录迭代序号：read() 返回 newest-first，seq 越小越新。
          // 同毫秒的行没有别的先后依据，用 seq 做 tie-breaker 让顺序确定。
          s.accountEvents.push({ ts: r.ts, account: r.account, seq: s.accountEvents.length });
        } else {
          s.missingAccountRows++;
        }
        if (r.model) s.models.add(r.model);
        if (r.channel) s.channels.add(r.channel);
        if (r.ts < s.first_ts) s.first_ts = r.ts;
        if (r.ts > s.last_ts) s.last_ts = r.ts;
      }

      const sessions = Array.from(map.values())
        .map((s) => {
          // 日志 read() 按时间倒序返回；切换次数必须按时间正序统计相邻账号变化。
          // 同毫秒时用 seq 反向定序（seq 大 = 迭代更晚 = 更旧，排前面），避免
          // 依赖稳定排序的隐式顺序。只要有一轮缺少账号信息，完整切换次数就不可知，
          // 保留 null 而不报低估值。
          const accountEvents = s.accountEvents.sort((a, b) => a.ts - b.ts || b.seq - a.seq);
          let switches = null;
          if (s.missingAccountRows === 0 && accountEvents.length > 0) {
            switches = 0;
            for (let i = 1; i < accountEvents.length; i++) {
              if (accountEvents[i].account !== accountEvents[i - 1].account) switches++;
            }
          }
          return {
            session_key: s.session_key,
            turns: s.turns,
            failed: s.failed,
            // P23-3：cancelled 从 P21-2 起就在 s 上累加，却一直没进响应对象——
            // 「客户端取消单列」在会话页等于没生效（turns 与 failed 之间差一截，
            // 界面把取消算成成功之外的空档）。结构与列表页 /v1/usage 对齐。
            cancelled: s.cancelled,
            tokens: s.tokens,
            account_count: s.accounts.size,
            // 按相邻轮次实际账号变化计数；有轮次缺账号时无法确认完整次数。
            switches,
            accounts: Array.from(s.accounts).slice(0, 6),
            models: Array.from(s.models).slice(0, 6),
            channels: Array.from(s.channels),
            first_ts: s.first_ts,
            last_ts: s.last_ts,
            duration_ms: s.last_ts - s.first_ts,
            avg_ms: s.ms_samples ? Math.round(s.ms_sum / s.ms_samples) : null,
          };
        })
        // 活跃优先：最近有轮次的会话排前面（排障看的是「刚才那条」）
        .sort((a, b) => b.last_ts - a.last_ts || b.turns - a.turns);

      return sendJSON(res, 200, {
        days,
        channel: ch,
        // 回显区域筛选，界面可与「网关请求」页签核对同一口径
        region: region || '',
        sessions,
        total: sessions.length,
        // 覆盖率如实给出：界面要能说「这里只覆盖有会话键的请求」
        coverage: {
          total_rows: totalRows,
          keyed_rows: keyedRows,
          share: totalRows ? Math.round((keyedRows / totalRows) * 1000) / 10 : 0,
        },
        // note 只说**语义**（键是内容指纹，不是会话 id）。覆盖率数字由 coverage
        // 结构字段给出、界面自己排版——同一件事在字符串里再抄一遍，
        // 数字改了字符串就会过期
        note: 'session_key 是 system + 首条 user + 首条 assistant 的内容指纹，不是会话 id：'
          + '同样的开场白隔几天再出现会落进同一行，所以「跨度」可能远大于一次连续对话。',
      });
    },
  },
  {
    // 上游消费明细（网页端「积分消费记录」的同一份数据）。
    //
    // 与本地请求日志是两套账：本地按「网关转发」记，上游按「实际计费」记，
    // 条数对不上（一次转发可能拆成多笔扣费）。所以这里只做原样呈现，
    // 不与请求日志强行对齐——对齐就是猜。
    //
    // 必须注册在 '/:ts' 之前：路由是锚定整串匹配，'/:ts' 会把
    // 'points-records' 当成 ts 吞掉。
    method: 'GET',
    path: '/points-records',
    handler: async ({ res, req }) => {
      const q = (k) => (req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1];
      const dq = (k) => decodeParam(q(k));
      const days = clampInt(dq('days'), 7, 1, 90);
      const page = clampInt(dq('page'), 1, 1, 1000);
      const limit = clampInt(dq('limit'), 50, 1, 200);
      const wantId = dq('account_id') ? Number(dq('account_id')) : null;

      const now = Math.floor(Date.now() / 1000);
      const startAt = now - days * 86400;
      const list = accounts.load().accounts.filter((a) => a.enabled && (!wantId || a.id === wantId));

      const perAccount = [];
      let totalCount = 0;
      let totalConsumed = 0;

      for (const a of list) {
        // 出站代理（E 包收口补点）：配置非法该账号出错误行，其余账号照常
        let agent;
        try { agent = web.agentFor(a); } catch (e) {
          perAccount.push({ id: a.id, name: accounts.displayName(a), nickname: a.nickname || '', ok: false, error: e.message, rows: [] });
          continue;
        }
        const r = await web.api.usageRecords(a.cookie, { startAt, endAt: now, page, limit, agent });
        if (!r.ok) {
          perAccount.push({ id: a.id, name: accounts.displayName(a), nickname: a.nickname || '', ok: false, error: r.error, rows: [] });
          continue;
        }
        totalCount += Number(r.total_count || 0);
        totalConsumed += Number(r.consumed_points || 0);
        perAccount.push({
          id: a.id,
          name: accounts.displayName(a),
          nickname: a.nickname || '',
          ok: true,
          total_count: Number(r.total_count || 0),
          consumed_points: Number(r.consumed_points || 0),
          rows: (r.list || []).map((it) => ({
            account_id: a.id,
            account: accounts.displayName(a),
            // 上游给的是秒级时间戳，这里统一成毫秒，前端与请求日志同口径
            ts: Number(it.createdAt || 0) * 1000,
            // pointsChange 是字符串且带负号（"-5.58"），转成数值便于排序与着色
            points: Number(it.pointsChange || 0),
            conversation: it.conversationName || '',
            package_id: it.packageId || '',
          })),
        });
      }

      // 合并成一个按时间倒序的流：网页端就是一条时间线，
      // 分账号各列一张表反而看不出「同一时刻哪几笔在一起」
      const merged = perAccount.flatMap((x) => x.rows)
        .sort((a, b) => b.ts - a.ts);

      return sendJSON(res, 200, {
        rows: merged,
        total: totalCount,
        consumed_points: Math.round(totalConsumed * 100) / 100,
        page,
        limit,
        days,
        accounts: perAccount.map(({ rows, ...rest }) => rest),
        note: '数据来自上游计费记录，与本地请求日志不是一一对应：一次转发可能拆成多笔扣费。',
      });
    },
  },
  {
    // 单条详情。按 ts 精确匹配（ms 级时间戳即 id）。
    method: 'GET',
    path: '/:ts',
    handler: ({ res, params }) => {
      const ts = Number(params[0]);
      if (!Number.isFinite(ts)) return sendJSON(res, 400, { error: 'ts 非法' });

      // 不加 limit 的 read 会全量载入解析，897 行没问题，
      // 但日志是滚动的，加 days 限制更稳
      const { rows } = reqlog.read({ limit: 0 });
      const row = rows.find((r) => Number(r.ts) === ts);
      if (!row) return sendJSON(res, 404, { error: '记录不存在（可能已随日志轮转删除）' });
      // 传全量行，并发判定才准（详情页同样要标出「差值可能含别人消耗」）。
      // 与列表接口走**同一条 attach 链**：少一环就会出现「列表显示 TRAE 消耗、
      // 点进详情却是搭子的游标差」这种自相矛盾
      const [withCost] = attachCreditSplit(attachQoderCredits(attachTwCredits(attachQwCredits(
        stripDumateCursor(pointsCursor.attachCosts([row], rows)),
      ))));
      return sendJSON(res, 200, withCost);
    },
  },
];

module.exports = { routes, rotatedPathOf };
