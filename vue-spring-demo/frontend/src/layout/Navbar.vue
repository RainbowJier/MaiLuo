<script setup>
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessageBox } from 'element-plus';

import { useUserStore } from '@/stores/user';

defineProps({
  collapsed: { type: Boolean, default: false },
});

const emit = defineEmits(['update:collapsed']);

const route = useRoute();
const router = useRouter();
const userStore = useUserStore();

// 首页只显示一级；业务页显示「首页 / 分组 / 页面」
const breadcrumb = computed(() => {
  const items = [{ title: '首页', to: '/dashboard' }];
  if (route.name !== 'dashboard') {
    if (route.meta.group) items.push({ title: route.meta.group });
    items.push({ title: route.meta.title });
  }
  return items;
});

async function handleLogout() {
  try {
    await ElMessageBox.confirm('确定退出登录吗？', '提示', {
      type: 'warning',
      confirmButtonText: '退出',
      cancelButtonText: '取消',
    });
  } catch {
    return; // 用户取消
  }
  userStore.logout();
  router.replace('/login');
}
</script>

<template>
  <div class="navbar">
    <el-icon class="navbar-fold" :size="18" @click="emit('update:collapsed', !collapsed)">
      <Expand v-if="collapsed" />
      <Fold v-else />
    </el-icon>

    <el-breadcrumb separator="/">
      <el-breadcrumb-item v-for="item in breadcrumb" :key="item.title" :to="item.to">
        {{ item.title }}
      </el-breadcrumb-item>
    </el-breadcrumb>

    <div class="navbar-right">
      <el-dropdown trigger="click" @command="handleLogout">
        <span class="navbar-user">
          <el-avatar :size="30" class="navbar-avatar">{{ userStore.displayName.slice(0, 1) || '访' }}</el-avatar>
          <span class="navbar-name">{{ userStore.displayName || '加载中…' }}</span>
          <!-- 昵称与角色名相同（如内置 admin）时不再重复显示 -->
          <span
            v-if="userStore.userInfo?.roleName && userStore.userInfo.roleName !== userStore.displayName"
            class="navbar-role"
          >
            {{ userStore.userInfo.roleName }}
          </span>
          <el-icon class="navbar-arrow">
            <ArrowDown />
          </el-icon>
        </span>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="logout">
              <el-icon>
                <SwitchButton />
              </el-icon>
              退出登录
            </el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </div>
  </div>
</template>

<style scoped>
.navbar {
  height: 56px;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 16px 0 12px;
}

.navbar-fold {
  cursor: pointer;
  color: #606266;
}

.navbar-fold:hover {
  color: var(--el-color-primary);
}

.navbar-right {
  margin-left: auto;
}

.navbar-user {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  outline: none;
  color: #303133;
}

.navbar-avatar {
  background: var(--el-color-primary);
  font-weight: 600;
}

.navbar-role {
  color: #909399;
  font-size: 12px;
}

.navbar-arrow {
  color: #909399;
  font-size: 12px;
}
</style>
