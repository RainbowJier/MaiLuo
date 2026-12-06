<script setup>
import { reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Lock, User } from '@element-plus/icons-vue';

import { useUserStore } from '@/stores/user';

const route = useRoute();
const router = useRouter();
const userStore = useUserStore();

const formRef = ref();
const loading = ref(false);
// 用户名预填默认账号，方便首次体验；密码不预填
const form = reactive({ username: 'admin', password: '' });

const rules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
};

async function handleLogin() {
  if (loading.value) return; // 回车与点击可能在同一瞬间各触发一次
  const valid = await formRef.value.validate().catch(() => false);
  if (!valid) return;

  loading.value = true;
  try {
    await userStore.login(form);
    // 只接受站内路径，防止 ?redirect=https://evil.example 这类开放重定向
    const redirect = route.query.redirect;
    const target = typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//')
      ? redirect
      : '/';
    router.replace(target);
  } catch {
    // 账号密码错误等提示已由 request 统一弹出，停留在登录页
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-page">
    <el-card class="login-card" shadow="always">
      <h1 class="login-title">后台管理系统</h1>
      <p class="login-subtitle">Vue 3 + Spring Boot 前后端分离演示项目</p>

      <el-form ref="formRef" :model="form" :rules="rules" size="large" @submit.prevent="handleLogin">
        <el-form-item prop="username">
          <!-- 明确的 autocomplete 语义，让密码管理器按「登录表单」正确关联账号与密码 -->
          <el-input v-model="form.username" placeholder="用户名" :prefix-icon="User" autocomplete="username" autofocus />
        </el-form-item>
        <el-form-item prop="password">
          <!-- 回车由表单自身的 submit 处理，不再挂 keyup.enter 以免触发两次登录 -->
          <el-input
            v-model="form.password"
            type="password"
            placeholder="密码"
            :prefix-icon="Lock"
            show-password
            autocomplete="current-password"
          />
        </el-form-item>
        <el-form-item>
          <el-button class="login-button" type="primary" native-type="submit" :loading="loading">登录</el-button>
        </el-form-item>
      </el-form>

      <p class="login-hint">默认账号：admin　密码：admin123</p>
    </el-card>
  </div>
</template>

<style scoped>
.login-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #1f2937 0%, #374151 50%, #2563eb 100%);
}

.login-card {
  width: 380px;
  border-radius: 10px;
}

.login-title {
  margin: 0;
  font-size: 22px;
  text-align: center;
  color: #303133;
}

.login-subtitle {
  margin: 8px 0 24px;
  text-align: center;
  color: #909399;
  font-size: 13px;
}

.login-button {
  width: 100%;
}

.login-hint {
  margin: 4px 0 0;
  text-align: center;
  color: #909399;
  font-size: 12px;
}
</style>
