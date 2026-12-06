<script setup>
import { onMounted, ref } from 'vue';

import Navbar from './Navbar.vue';
import Sidebar from './Sidebar.vue';
import { useUserStore } from '@/stores/user';

const userStore = useUserStore();
const collapsed = ref(false);

// 刷新页面后 token 还在，但用户信息丢了：进框架时补拉一次
onMounted(async () => {
  if (userStore.token && !userStore.userInfo) {
    try {
      await userStore.fetchUserInfo();
    } catch {
      // 令牌失效时 request 拦截器已跳转登录页
    }
  }
});
</script>

<template>
  <el-container class="layout">
    <el-aside class="layout-aside" :width="collapsed ? '64px' : '210px'">
      <Sidebar :collapsed="collapsed" />
    </el-aside>
    <el-container class="layout-body">
      <el-header class="layout-header" height="56px">
        <Navbar v-model:collapsed="collapsed" />
      </el-header>
      <el-main class="layout-main">
        <router-view />
      </el-main>
    </el-container>
  </el-container>
</template>

<style scoped>
.layout {
  height: 100%;
}

.layout-aside {
  background: #1f2937;
  transition: width 0.2s;
  overflow: hidden;
}

.layout-body {
  min-width: 0;
}

.layout-header {
  padding: 0;
  background: #fff;
  border-bottom: 1px solid #e4e7ed;
}

.layout-main {
  padding: 16px;
}
</style>
