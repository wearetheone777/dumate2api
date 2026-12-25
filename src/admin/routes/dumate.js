// src/admin/routes/dumate.js - 搭子网页端只读查询（会话 / 项目 / MCP connector）
//
// 除 `/billing-check` 之外全部只读：不打模型、不消耗额度、不改账号状态。所以
// 失败**不喂池**（读接口的失败与账号健康无关，罚号只会让对话请求被无辜跳过）。
// `/billing-check` 是**计费请求**，核心已抽到 `src/dumate-rate-probe.js`——
// 那边的头注释写清了默认关闭、日上限、口径不可互比三条纪律。
//
// 端点在 `www.dumate.cn`（网页端），鉴权是网页 cookie——不是
// `dumate-svc.baidu.com` 的 app token（打那边一律 nginx 404）。
const { sendJSON } = require('../router');
const api = require('../../dumate-web-api');
// 探针核心（含口径说明 BILLING_NOTE）：手点与自动重测共用同一份实现，
// 响应里的 note 字段由它给
const rateProbe = require('../../dumate-rate-probe');
const { safeDecode } = require('../qs');

const routes = [
  {
    // 会话列表。含标题/时间/目录/模型档位/代码改动统计。
    method: 'GET',
    path: '/sessions',
    handler: async ({ res }) => {
      const r = await api.listSessions();
      if (!r.ok) return sendJSON(res, 200, { sessions: [], count: 0, error: r.error });
      return sendJSON(res, 200, {
        sessions: r.sessions,
        count: r.sessions.length,
        account: r.account || '',
        // 目录是**发起会话那台机器**的本机路径，换机器就失效——界面要标出来
        note: 'directory 是发起会话那台机器的本机路径，不代表当前机器上存在',
      });
    },
  },
  {
    // 单条会话元数据。**参数名必须是 sessionID**（传 id 上游回参数错误）。
    // 且它**不含消息历史**——消息在本地目录里，上游没有拉整段对话的接口。
    method: 'GET',
    path: '/sessions/:id',
    handler: async ({ res, params }) => {
      const r = await api.sessionDetail(params[0]);
      if (!r.ok) return sendJSON(res, 200, { session: null, error: r.error });
      return sendJSON(res, 200, {
        session: r.session,
        note: '这是会话元数据，不含消息历史（消息在本地 session 目录里）',
      });
    },
  },
  {
    method: 'GET',
    path: '/projects',
    handler: async ({ res }) => {
      const r = await api.listProjects();
      return sendJSON(res, 200, {
        projects: r.projects || [], total: r.total || 0, error: r.error || '',
      });
    },
  },
  {
    // 已装的 MCP connector。空列表是**真实结果**（本账号一个都没装），
    // 不是错误——要证明端点活着看 /connectors/templates（50 个模板恒有）。
    method: 'GET',
    path: '/connectors',
    handler: async ({ res }) => {
      const r = await api.listConnectors();
      return sendJSON(res, 200, {
        connectors: r.connectors || [], total: r.total || 0, error: r.error || '',
        note: '空列表 = 该账号未安装任何 connector（不是接口失败）',
      });
    },
  },
  {
    // 官方内置 MCP connector 模板（50 个）。每条带 serverUrl 与 transProtocol。
    method: 'GET',
    path: '/connectors/templates',
    handler: async ({ res }) => {
      const r = await api.connectorTemplates();
      return sendJSON(res, 200, {
        templates: r.templates || [], total: r.total || 0, error: r.error || '',
        note: 'authType=oauth2 的模板需要各自授权流程，不能只塞 token',
      });
    },
  },
  {
    // 技能广场：端点不存在。这里给明确的「不支持」而不是让前端猜 URL。
    method: 'GET',
    path: '/skills',    handler: async ({ res }) => {
      const r = await api.skillsSquare();
      return sendJSON(res, 200, { skills: [], unsupported: true, error: r.error });
    },
  },
  {
    // 本地会话工作目录（2026-11-06 清单项 7）：dir = session 的 directory
    // 字段（本机路径），file 省略 = 列目录，传 = 读文本。安全锚定在
    // ~/.qianfan/workspace/sessions/ 下（dumate-web-api.safeLocalPath，
    // 穿越一律拒绝）——directory 来自上游数据、file 来自用户，两个都
    // 不可信。只读，单文件 2MB 上限。
    method: 'GET',
    path: '/local-files',
    handler: async ({ res, req }) => {
      const url = new URL(req.url, 'http://localhost');
      const dir = url.searchParams.get('dir') || '';
      const file = url.searchParams.get('file');
      if (!dir) return sendJSON(res, 400, { ok: false, error: 'dir 参数必填（会话的 directory）' });
      if (file === null) return sendJSON(res, 200, api.listLocalFiles(dir));
      return sendJSON(res, 200, api.readLocalFile(dir, file));
    },
  },
  {
    // 计费自检探针（2026-11-01，与 Qoder/TRAE/千问的同名端点对齐）。
    // 口径：发一个小请求，**网页余额前后差值** = 本次实测消耗（与 chatlab
    // 的 costOf 同一份实现）→ 每千 token 积分成本。搭子没有标称倍率，
    // 所以没有 expected/ratio——这不是缺失，是上游真没有这个字段。
    // **会真实消耗积分**：数数请求 + 512 预算，单次成本实测在分毫级。
    // 探针核心已抽到 `src/dumate-rate-probe.js`（自动重测走同一条链路，
    // 两处各写一份必然漂移），这里只做 HTTP 包装：响应形状保持原样不变。
    method: 'GET',
    path: '/billing-check',
    handler: async ({ req, res }) => {
      const raw = safeDecode(((req.url.match(/[?&]model=([^&]*)/) || [])[1] || '')).replace(/^dumate\//, '').trim();
      const r = await rateProbe.measureOnce({ model: raw });
      if (!r.ok) {
        return sendJSON(res, 200, {
          ok: false, model: r.model, mapped: r.mapped, error: r.error, elapsedMs: r.elapsedMs,
        });
      }
      try { require('../auth').audit('admin', 'dumate_billing_check', r.mapped, `cost=${r.cost} tokens=${r.tokens}`); } catch (e) { /* 审计失败不影响结果 */ }
      const { accountId, ...body } = r;   // 老响应没有这个字段，不带出去
      return sendJSON(res, 200, body);
    },
  },
];

module.exports = { routes };
