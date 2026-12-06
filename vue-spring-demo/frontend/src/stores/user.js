import { defineStore } from 'pinia';

import { getMe, login } from '@/api/auth';
import { clearToken, getToken, setToken } from '@/utils/auth';

export const useUserStore = defineStore('user', {
  state: () => ({
    token: getToken(),
    userInfo: null,
  }),
  getters: {
    displayName: (state) => state.userInfo?.nickname || state.userInfo?.username || '',
  },
  actions: {
    async login(form) {
      const data = await login(form);
      this.token = data.token;
      this.userInfo = data.user;
      setToken(data.token);
    },
    /** 刷新页面后 token 还在 localStorage，用它恢复用户信息 */
    async fetchUserInfo() {
      this.userInfo = await getMe();
      return this.userInfo;
    },
    logout() {
      this.token = '';
      this.userInfo = null;
      clearToken();
    },
  },
});
