// src/dumate-task-types.js - 搭子成长计划任务的「能不能自动做」分类（单一来源）
//
// 为什么单独一个文件：这张任务类型表有两个消费方——`task-runner.js`
// （决定跑不跑任务）与 `dumate-rewards.js`（管理端把「能自动/需手动」
// 如实告诉用户）。同一事实写两份必然漂移，所以分类只在这里定义。
//
// 分类依据是实测与社区裁定，不是猜测：
//   QUERY_INPUT  可自动：任务自带 query，发一条内容匹配的消息即可满足
//   USE_SKILL    可自动：走一次带技能的对话即可触发上报
//   DUAL_LOGIN / MOBILE_PUSH / DOWNLOAD_MOBILE_CHAT / INVITATION / INVITED /
//   FIRST_PRO_AUTO_RENEW / PRO_AUTO_RENEW / COFFEE2026
//                不可自动：要真实手机端登录、真人注册/邀请、付费自动续费——
//                伪造这些行为等于替用户做他没做的事，一律跳过
//   其余类型     需手动：上游没给可靠的可自动化证据（如 PC_PUSH 要求桌面端），
//                不硬做
const AUTO_TYPES = new Set(['QUERY_INPUT', 'USE_SKILL']);
const NEVER_AUTO_TYPES = new Set([
  'DUAL_LOGIN', 'MOBILE_PUSH', 'DOWNLOAD_MOBILE_CHAT', 'INVITATION', 'INVITED',
  'FIRST_PRO_AUTO_RENEW', 'PRO_AUTO_RENEW', 'COFFEE2026',
]);

/**
 * 把一个成长计划任务分成三类。
 *
 * @returns {{kind:'auto'|'never'|'manual', auto:boolean, reason:string}}
 *   auto   = 本系统可以自动完成（QUERY_INPUT / USE_SKILL）
 *   never  = 上游要求真实行为/付费/邀请，永远不自动做
 *   manual = 没有可靠证据能自动做，留给用户手动
 */
function classifyTaskKind(task) {
  const type = String((task && task.task_type) || '').trim().toUpperCase();
  if (AUTO_TYPES.has(type)) {
    return {
      kind: 'auto',
      auto: true,
      reason: type === 'QUERY_INPUT'
        ? '可自动：任务自带 query，发一条内容匹配的消息后上报'
        : '可自动：走一次带技能的对话后上报',
    };
  }
  if (NEVER_AUTO_TYPES.has(type)) {
    return {
      kind: 'never',
      auto: false,
      reason: '需真实客户端/邀请/付费行为，不代为伪造',
    };
  }
  return {
    kind: 'manual',
    auto: false,
    reason: type ? `类型 ${type} 没有可靠的可自动化证据，需手动完成` : '任务缺少类型，需手动完成',
  };
}

module.exports = { AUTO_TYPES, NEVER_AUTO_TYPES, classifyTaskKind };
