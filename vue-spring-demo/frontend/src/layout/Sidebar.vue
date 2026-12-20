<script setup>
import { useRoute } from 'vue-router';

defineProps({
  collapsed: { type: Boolean, default: false },
});

const route = useRoute();
</script>

<template>
  <div class="sidebar">
    <div class="sidebar-logo">
      <el-icon :size="22" color="#ffffff">
        <Platform />
      </el-icon>
      <span v-show="!collapsed" class="sidebar-title">后台管理系统</span>
    </div>
    <!-- router 模式：menu-item 的 index 即路由路径 -->
    <el-menu
      class="sidebar-menu"
      :default-active="route.path"
      :collapse="collapsed"
      :collapse-transition="false"
      background-color="#1f2937"
      text-color="#cbd5e1"
      active-text-color="#ffffff"
      router
    >
      <el-menu-item index="/dashboard">
        <el-icon>
          <Odometer />
        </el-icon>
        <template #title>首页</template>
      </el-menu-item>
      <el-sub-menu index="/system">
        <template #title>
          <el-icon>
            <Setting />
          </el-icon>
          <span>系统管理</span>
        </template>
        <el-menu-item index="/system/user">
          <el-icon>
            <User />
          </el-icon>
          <template #title>用户管理</template>
        </el-menu-item>
        <el-menu-item index="/system/role">
          <el-icon>
            <UserFilled />
          </el-icon>
          <template #title>角色管理</template>
        </el-menu-item>
        <el-menu-item index="/system/department">
          <el-icon>
            <OfficeBuilding />
          </el-icon>
          <template #title>部门管理</template>
        </el-menu-item>
      </el-sub-menu>
    </el-menu>
  </div>
</template>

<style scoped>
.sidebar {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.sidebar-logo {
  height: 56px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 18px;
  color: #fff;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.sidebar-title {
  line-height: 1;
}

.sidebar-menu {
  flex: 1;
  border-right: none;
  overflow: hidden;
}

.sidebar-menu:not(.el-menu--collapse) {
  width: 100%;
}

.sidebar-menu :deep(.el-menu-item:hover),
.sidebar-menu :deep(.el-sub-menu__title:hover) {
  background-color: rgba(255, 255, 255, 0.06);
}

.sidebar-menu :deep(.el-menu-item.is-active) {
  background-color: var(--el-color-primary);
  color: #fff;
}
</style>
