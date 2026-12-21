// web/src/utils/accountErr.ts - 「账号池为空」不是「读取失败」
//
// 四条直连通道的后端接口在账号列表为空时会顺带回一条 error 文案
// （Qwen 的 NO_ACCOUNT、Qoder/TRAE/WorkBuddy 的「没有国内账号」…）。
// 前端如果把任何非空 error 都当故障，首次使用（还没加账号）的人会看到
// 「读取账号失败：还没有账号」——把正常空态说成系统坏了，方向完全相反。
//
// 判据只认**明确的空池措辞**，不猜其它错误：
//   - 「还没有 / 没有 / 尚未添加 / 未添加 … 账号」
//   - 「No account」/「NO_ACCOUNT」这类 code
// 网络失败、未授权、上游 5xx 都不匹配，仍走失败横幅。
const EMPTY_POOL_RE = /(没有|还没有|尚未添加|未添加|暂无)[^，。；:：]{0,12}账号|no[_\s-]*account/i

/** 这条 error 是不是「账号池为空」这一正常状态 */
export function isEmptyPoolError(msg?: string | null): boolean {
  return EMPTY_POOL_RE.test(String(msg || ''))
}