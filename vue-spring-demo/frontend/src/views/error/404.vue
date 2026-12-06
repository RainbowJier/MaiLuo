<script setup>
import { useRouter } from 'vue-router';

const router = useRouter();
</script>

<template>
  <div class="not-found">
    <el-card shadow="never" class="not-found-card">
      <p class="not-found-code">404</p>
      <p class="not-found-text">页面不存在或已被移除</p>
      <el-button type="primary" @click="router.replace('/')">回到首页</el-button>
    </el-card>
  </div>
</template>

<style scoped>
.not-found {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
}

.not-found-card {
  width: 320px;
  text-align: center;
  border-radius: 10px;
}

.not-found-code {
  margin: 8px 0 0;
  font-size: 56px;
  font-weight: 700;
  line-height: 1;
  color: var(--el-color-primary);
}

.not-found-text {
  margin: 12px 0 20px;
  color: #909399;
}
</style>
