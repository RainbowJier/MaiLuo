import axios from 'axios';
import { ElMessage } from 'element-plus';

import { clearToken, getToken } from '@/utils/auth';

const service = axios.create({
  baseURL: '/api',
  timeout: 15000,
});

service.interceptors.request.use((config) => {
  const token = getToken();
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

let leaving = false;

function goToLogin() {
  if (leaving) return;
  leaving = true;
  const back = window.location.pathname + window.location.search;
  // 用整页跳转而不是 router.push：避免 request ↔ router ↔ store 互相引用
  window.location.replace(`/login?redirect=${encodeURIComponent(back)}`);
}

/**
 * 后端约定：成功响应为 HTTP 2xx + { code, message, data }，这里直接把 data 交给调用方。
 * 出错时统一弹出后端给出的中文说明，再以 rejected Promise 结束，调用方只需 catch。
 */
service.interceptors.response.use(
  (response) => {
    const body = response.data;
    return body && typeof body === 'object' && 'code' in body ? body.data : body;
  },
  (error) => {
    const response = error.response;
    let message = '网络异常或服务器未启动，请稍后重试';
    if (response) {
      message = response.data?.message || `请求失败（HTTP ${response.status}）`;
      // 登录已过期：清掉本地令牌并回到登录页。
      // 登录页自身的 401 是「账号或密码错误」，只提示、不跳转。
      if (response.status === 401 && window.location.pathname !== '/login') {
        clearToken();
        goToLogin();
        return new Promise(() => {});
      }
    }
    // grouping: 同文案的提示合并成一条，避免两个并发请求各弹一个
    ElMessage.error({ message, grouping: true });
    return Promise.reject(new Error(message));
  },
);

export default service;
