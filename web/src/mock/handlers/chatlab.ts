// web/src/mock/handlers/chatlab.ts - 聊天测试台（模型清单 / 会话消耗 / 试调）
//
// 流式试调的 SSE 在 mock/index.ts 的 fetch 守卫里单独处理，这里只给 axios
// 路径（/chatlab/models、session-cost、非流式 /chatlab/chat）与两条直连
// 通道的模型清单（chatlab 自己发的带前缀的模型名）。
import type { MockRoute, MockRequest } from '../types'

const NOW = Date.now()

export default [
  {
    method: 'GET',
    path: '/chatlab/models',
    handler: () => ({
      exposed: [
        { id: 'model-text', kind: 'upstream', mapped: 'model-text' },
        { id: 'glm-5', kind: 'upstream', mapped: 'glm-5' },
      ],
      tiers: [
        { id: 'dm-auto-model/text.L0', kind: 'upstream', mapped: 'dm-auto-model/text.L0' },
        { id: 'dm-auto-model/text.L1', kind: 'upstream', mapped: 'dm-auto-model/text.L1' },
        { id: 'dm-auto-model/text.L2', kind: 'upstream', mapped: 'dm-auto-model/text.L2' },
      ],
      qianfan: [
        { id: 'qianfan/qwen3.5-35b-a3b', kind: 'upstream', mapped: 'qianfan/qwen3.5-35b-a3b' },
      ],
      aliases: [
        { id: 'claude-3-5-sonnet', kind: 'alias', mapped: 'model-text' },
        { id: 'gpt-4o', kind: 'alias', mapped: 'glm-5' },
      ],
      fallback: 'model-text',
    }),
  },
  {
    method: 'GET',
    path: '/chatlab/session-cost',
    handler: () => ({
      ok: true,
      balance: 12_345.6,
      consumed: 18.42,
      since: NOW - 30 * 60_000,
    }),
  },
  {
    method: 'POST',
    path: '/chatlab/session-cost/reset',
    handler: () => ({ ok: true }),
  },
  {
    method: 'GET',
    path: '/chatlab/qoder-models',
    handler: () => ({
      region: 'cn',
      models: [
        { id: 'gfmodel', name: 'GfModel', prefixed: 'qoder/gfmodel', rate: 0.1 },
        { id: 'gmodel', name: 'GModel', prefixed: 'qoder/gmodel', rate: 1 },
      ],
      error: '',
    }),
  },
  {
    method: 'GET',
    path: '/chatlab/workbuddy-models',
    handler: (req: MockRequest) => ({
      region: req.query.get('region') || 'cn',
      models: [
        { id: 'hy4flash-free', name: 'HY4 Flash（免费）', prefixed: 'workbuddy/hy4flash-free', rate: 0 },
        { id: 'glm-5.3', name: 'GLM-5.3', prefixed: 'workbuddy/glm-5.3', rate: 1 },
      ],
      error: '',
    }),
  },
  {
    method: 'POST',
    path: '/chatlab/chat',
    // 非流式试调（fetch 守卫只接 stream:true，这条走 axios）：
    // 返回一条结构化回复，走页面的 data.content / usage / cost 字段
    handler: (req: MockRequest) => ({
      ok: true,
      model: (req.body || {})?.model || 'model-text',
      mapped_model: (req.body || {})?.model || 'model-text',
      account: '周小舟（假数据）',
      content: '这是一条假数据回答：非流式试调路径，用来验证气泡渲染与消耗显示。\n\n要点：内容换行、代码块、以及 cost/usage 字段都要正常显示。',
      reasoning: '假数据思维链：先确认请求形状，再组织回答。',
      usage: { input: 2400, output: 380, total: 2780 },
      cost: 0.08,
      ms: 2100,
    }),
  },
] satisfies MockRoute[]
