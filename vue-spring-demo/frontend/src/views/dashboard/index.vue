<script setup>
import { computed, onMounted, ref } from 'vue';

import { getStats } from '@/api/dashboard';
import { useUserStore } from '@/stores/user';

const userStore = useUserStore();
const stats = ref(null);

const greeting = computed(() => {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了';
  if (hour < 12) return '上午好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
});

const cards = computed(() => [
  { label: '用户总数', value: stats.value?.userTotal ?? '-', icon: 'User', color: '#409eff' },
  { label: '启用用户', value: stats.value?.userActive ?? '-', icon: 'CircleCheck', color: '#67c23a' },
  { label: '角色数量', value: stats.value?.roleTotal ?? '-', icon: 'UserFilled', color: '#e6a23c' },
]);

async function load() {
  try {
    stats.value = await getStats();
  } catch {
    // 错误提示已由 request 统一处理，看板保留占位符
  }
}

onMounted(load);
</script>

<template>
  <div class="page">
    <el-card shadow="never">
      <h2 class="welcome-title">{{ greeting }}，{{ userStore.displayName || '管理员' }}</h2>
      <p class="welcome-desc">
        这是一个 Vue 3 + Spring Boot 前后端分离的后台管理演示项目，可从左侧「系统管理」体验用户与角色的增删改查。
      </p>
    </el-card>

    <el-row :gutter="16">
      <el-col v-for="card in cards" :key="card.label" :xs="24" :sm="8">
        <el-card shadow="never" class="stat-card">
          <div class="stat-body">
            <el-icon class="stat-icon" :size="30" :style="{ color: card.color }">
              <component :is="card.icon" />
            </el-icon>
            <div>
              <div class="stat-value">{{ card.value }}</div>
              <div class="stat-label">{{ card.label }}</div>
            </div>
          </div>
        </el-card>
      </el-col>
    </el-row>

    <el-card shadow="never">
      <template #header>
        <span class="table-title">最近新增用户</span>
      </template>
      <el-table :data="stats?.recentUsers || []" stripe>
        <el-table-column prop="id" label="ID" width="70" />
        <el-table-column prop="username" label="用户名" min-width="120" />
        <el-table-column prop="nickname" label="昵称" min-width="120" />
        <el-table-column label="角色" min-width="120">
          <template #default="{ row }">
            <el-tag v-if="row.roleName" :type="row.roleCode === 'admin' ? 'danger' : 'info'" effect="plain">
              {{ row.roleName }}
            </el-tag>
            <span v-else class="text-muted">未分配</span>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="90" align="center">
          <template #default="{ row }">
            <el-tag :type="row.status === 1 ? 'success' : 'info'" effect="light" size="small">
              {{ row.status === 1 ? '启用' : '停用' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="createdAt" label="创建时间" width="170" />
      </el-table>
    </el-card>
  </div>
</template>

<style scoped>
.welcome-title {
  margin: 0 0 8px;
  font-size: 20px;
  font-weight: 600;
}

.welcome-desc {
  margin: 0;
  color: #606266;
  line-height: 1.7;
}

.stat-card {
  margin-bottom: 16px;
}

.stat-body {
  display: flex;
  align-items: center;
  gap: 16px;
}

.stat-icon {
  flex-shrink: 0;
}

.stat-value {
  font-size: 24px;
  font-weight: 600;
  line-height: 1.2;
}

.stat-label {
  margin-top: 4px;
  color: #909399;
  font-size: 13px;
}
</style>
