import axios from 'axios'

const client = axios.create({
  baseURL: '/api/admin',
  timeout: 30000,
  withCredentials: true,
})

client.interceptors.response.use(
  (res) => res,
  (err) => {
    const status = err.response?.status
    // 只有管理员会话失效才跳登录页。会话失效的唯一口径是 router.js 的
    // { error: 'unauthorized' }；业务接口的 401 是「提交的凭据本身无效」
    //（例如搭子 Cookie 校验失败），必须留在当前页面让调用方就地展示错误，
    // 否则添加账号弹窗会被整页跳转吞掉，用户只看到登录页。
    const sessionExpired =
      status === 401 && err.response?.data?.error === 'unauthorized'
    if (sessionExpired && !window.location.hash.startsWith('#/login')) {
      window.location.hash = '#/login'
    }
    return Promise.reject(err)
  },
)

export default client
