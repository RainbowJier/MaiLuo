<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Plus, RefreshLeft, Search } from '@element-plus/icons-vue';

import { getDepartmentTree } from '@/api/department';
import { listAllRoles } from '@/api/role';
import {
  createUser,
  deleteUser,
  pageUsers,
  resetUserPassword,
  updateUser,
  updateUserStatus,
} from '@/api/user';

/** 与后端保持一致：内置超管不可删除、不可停用 */
const BUILTIN_ADMIN = 'admin';

/* ---------- 部门树转换 ---------- */
function mapDeptTree(nodes, ancestorDisabled = false) {
  return (nodes || []).map((node) => {
    const unavailable = ancestorDisabled || node.status !== 1;
    return {
      ...node,
      deptName: unavailable
        ? `${node.deptName}（${node.status !== 1 ? '已停用' : '上级已停用'}）`
        : node.deptName,
      disabled: unavailable,
      children: mapDeptTree(node.children, unavailable),
    };
  });
}

function findDepartment(nodes, id) {
  for (const node of nodes) {
    if (node.id === id) return node;
    const found = findDepartment(node.children || [], id);
    if (found) return found;
  }
  return null;
}

/* ---------- 列表与查询 ---------- */
const query = reactive({ page: 1, size: 10, keyword: '', status: '', deptId: null });
const list = ref([]);
const total = ref(0);
const loading = ref(false);
const roles = ref([]);
const deptTreeOptions = ref([]);

async function load() {
  loading.value = true;
  try {
    const params = { page: query.page, size: query.size };
    const keyword = query.keyword.trim();
    if (keyword) params.keyword = keyword;
    if (query.status !== '' && query.status != null) params.status = query.status;
    if (query.deptId != null && query.deptId !== '') params.deptId = query.deptId;
    const data = await pageUsers(params);
    list.value = data.list;
    total.value = data.total;
  } catch {
    // 错误提示已由 request 统一处理
  } finally {
    loading.value = false;
  }
}

async function loadRoles() {
  try {
    roles.value = await listAllRoles();
  } catch {
    // 错误提示已由 request 统一处理
  }
}

async function loadDepartments() {
  try {
    const data = await getDepartmentTree();
    deptTreeOptions.value = Array.isArray(data) ? data : [];
    return true;
  } catch {
    // 错误提示已由 request 统一处理
    return false;
  }
}

function handleSearch() {
  query.page = 1;
  load();
}

function resetSearch() {
  query.keyword = '';
  query.status = '';
  query.deptId = null;
  handleSearch();
}

function handleSizeChange() {
  // 直接回第一页并重查：current-change 只在点击页码时触发，
  // 外部把 current-page 改回 1 不会触发它，否则停在第 2 页换条数时列表不会刷新
  query.page = 1;
  load();
}

/* ---------- 新增 / 编辑弹窗 ---------- */
const dialog = reactive({ visible: false, mode: 'create', id: null, submitting: false });
const formRef = ref();
const currentDept = ref(null);
const emptyForm = () => ({
  username: '',
  password: '',
  nickname: '',
  email: '',
  phone: '',
  roleId: null,
  deptId: null,
  status: 1,
  remark: '',
});
const form = reactive(emptyForm());
const isCreate = computed(() => dialog.mode === 'create');

// 保留完整路径以回显原部门；停用部门及其下级不可新分配。
const dialogDeptTree = computed(() => {
  const tree = mapDeptTree(deptTreeOptions.value);
  if (!isCreate.value && currentDept.value && !findDepartment(tree, currentDept.value.id)) {
    tree.push({ ...currentDept.value, deptName: `${currentDept.value.deptName || '原部门'}（不可用）`, disabled: true, children: [] });
  }
  return tree;
});
const submitError = ref('');

// 与后端 Rules 中的正则保持一致
const rules = computed(() => ({
  username: [
    { required: true, message: '请输入用户名', trigger: 'blur' },
    { pattern: /^[A-Za-z0-9_]{3,30}$/, message: '3-30 位字母、数字或下划线', trigger: 'blur' },
  ],
  password: [
    { required: true, message: '请输入密码', trigger: 'blur' },
    { pattern: /^[\x21-\x7E]{6,64}$/, message: '6-64 位字母、数字或符号（不含空格和中文）', trigger: 'blur' },
  ],
  nickname: [
    { required: true, message: '请输入昵称', trigger: 'blur' },
    { max: 30, message: '昵称最多 30 个字符', trigger: 'blur' },
  ],
  email: [
    { max: 100, message: '邮箱最多 100 个字符', trigger: 'blur' },
    { pattern: /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/, message: '邮箱格式不正确', trigger: 'blur' },
  ],
  phone: [{ pattern: /^1[3-9]\d{9}$/, message: '手机号格式不正确', trigger: 'blur' }],
  roleId: [{ required: true, message: '请选择角色', trigger: 'change' }],
  deptId: isCreate.value ? [{ required: true, message: '请选择部门', trigger: 'change' }] : [],
}));

async function openCreate() {
  if (!await loadDepartments()) return;
  submitError.value = '';
  Object.assign(form, emptyForm());
  currentDept.value = null;
  dialog.mode = 'create';
  dialog.id = null;
  dialog.visible = true;
}

async function openEdit(row) {
  if (!await loadDepartments()) return;
  submitError.value = '';
  Object.assign(form, {
    username: row.username,
    password: '',
    nickname: row.nickname || '',
    email: row.email || '',
    phone: row.phone || '',
    roleId: row.roleId,
    deptId: row.deptId ?? null,
    status: row.status,
    remark: row.remark || '',
  });
  currentDept.value = row.deptId != null ? { id: row.deptId, deptName: row.deptName } : null;
  dialog.mode = 'edit';
  dialog.id = row.id;
  dialog.visible = true;
}

async function submit() {
  submitError.value = '';
  const valid = await formRef.value.validate().catch(() => false);
  if (!valid) return;

  if (form.deptId != null && (isCreate.value || form.deptId !== currentDept.value?.id)) {
    const selected = findDepartment(dialogDeptTree.value, form.deptId);
    if (!selected || selected.disabled) {
      submitError.value = '停用部门及其下级不能新分配用户';
      return;
    }
  }

  dialog.submitting = true;
  try {
    const profile = {
      nickname: form.nickname.trim(),
      email: form.email.trim(),
      phone: form.phone.trim(),
      roleId: form.roleId,
      deptId: form.deptId ?? null,
      status: form.status,
      remark: form.remark.trim(),
    };
    if (isCreate.value) {
      await createUser({ ...profile, username: form.username.trim(), password: form.password });
    } else {
      await updateUser(dialog.id, profile);
    }
    ElMessage.success(isCreate.value ? '新增成功' : '保存成功');
    dialog.visible = false;
    // 列表按 id 倒序，新建的记录在第一页；停在第 2 页以上会看不到
    if (isCreate.value) query.page = 1;
    await load();
  } catch (error) {
    submitError.value = error.message || '保存失败，请重试';
  } finally {
    dialog.submitting = false;
  }
}

/* ---------- 行操作 ---------- */
// 用 @change 而不是 before-change 落库：键盘（空格键）切换开关会绕过 before-change
async function onStatusChange(row, val) {
  try {
    await updateUserStatus(row.id, val);
    ElMessage.success(val === 1 ? '已启用' : '已停用');
  } catch {
    row.status = val === 1 ? 0 : 1; // 失败时把开关弹回去（提示由 request 统一弹出）
    return;
  }
  await load();
}

async function handleResetPassword(row) {
  let value;
  try {
    ({ value } = await ElMessageBox.prompt(`为「${row.nickname}」设置新密码`, '重置密码', {
      inputType: 'password',
      inputValidator: (text) =>
        /^[\x21-\x7E]{6,64}$/.test(text || '') ? true : '6-64 位字母、数字或符号（不含空格和中文）',
    }));
  } catch {
    return; // 用户取消
  }
  try {
    await resetUserPassword(row.id, value);
    ElMessage.success('密码已重置');
  } catch {
    // 错误提示已由 request 统一处理
  }
}

async function handleDelete(row) {
  try {
    await ElMessageBox.confirm(`确定删除用户「${row.nickname}」吗？删除后不可恢复。`, '删除确认', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
  } catch {
    return; // 用户取消
  }
  try {
    await deleteUser(row.id);
    ElMessage.success('删除成功');
    // 当前页只剩这一条时回退一页，避免停在空页
    if (list.value.length === 1 && query.page > 1) query.page = 1;
    await load();
  } catch {
    // 错误提示已由 request 统一处理
  }
}

onMounted(() => {
  load();
  loadRoles();
  loadDepartments();
});
</script>

<template>
  <div class="page">
    <el-card shadow="never" class="toolbar-card">
      <el-form inline :model="query" @submit.prevent="handleSearch">
        <el-form-item label="关键字">
          <el-input
            v-model="query.keyword"
            placeholder="用户名 / 昵称 / 手机号"
            clearable
            style="width: 220px"
            @keydown.enter.prevent="handleSearch"
            @clear="handleSearch"
          />
        </el-form-item>
        <el-form-item label="部门">
          <el-tree-select
            v-model="query.deptId"
            :data="deptTreeOptions"
            node-key="id"
            :props="{ label: 'deptName', value: 'id', children: 'children' }"
            check-strictly
            clearable
            :render-after-expand="false"
            placeholder="全部部门"
            style="width: 180px"
            @change="handleSearch"
            @clear="handleSearch"
          />
        </el-form-item>
        <el-form-item label="状态">
          <el-select v-model="query.status" clearable placeholder="全部" style="width: 120px" @change="handleSearch">
            <el-option label="启用" :value="1" />
            <el-option label="停用" :value="0" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :icon="Search" @click="handleSearch">查询</el-button>
          <el-button :icon="RefreshLeft" @click="resetSearch">重置</el-button>
        </el-form-item>
      </el-form>
    </el-card>

    <el-card shadow="never">
      <div class="table-toolbar">
        <span class="table-title">用户列表</span>
        <el-button type="primary" :icon="Plus" @click="openCreate">新增用户</el-button>
      </div>

      <!-- 列宽合计需 ≤ 约 1080（1366 宽屏 + 侧栏展开时的表格宽度），否则固定的操作列会盖住「创建时间」 -->
      <el-table v-loading="loading" :data="list" stripe>
        <el-table-column prop="id" label="ID" width="54" />
        <el-table-column prop="username" label="用户名" min-width="96" show-overflow-tooltip />
        <el-table-column prop="nickname" label="昵称" min-width="84" show-overflow-tooltip />
        <el-table-column label="角色" min-width="100" show-overflow-tooltip>
          <template #default="{ row }">
            <el-tag v-if="row.roleName" :type="row.roleCode === 'admin' ? 'danger' : 'info'" effect="plain">
              {{ row.roleName }}
            </el-tag>
            <span v-else class="text-muted">未分配</span>
          </template>
        </el-table-column>
        <el-table-column label="部门" min-width="100" show-overflow-tooltip>
          <template #default="{ row }">
            <span>{{ row.deptName || '-' }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="email" label="邮箱" min-width="150" show-overflow-tooltip />
        <el-table-column prop="phone" label="手机号" width="114" />
        <el-table-column label="状态" width="70" align="center">
          <template #default="{ row }">
            <el-switch
              v-model="row.status"
              :active-value="1"
              :inactive-value="0"
              :disabled="row.username === BUILTIN_ADMIN"
              @change="(val) => onStatusChange(row, val)"
            />
          </template>
        </el-table-column>
        <el-table-column prop="createdAt" label="创建时间" width="160" />
        <el-table-column label="操作" width="168" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
            <!-- 内置管理员固定绑定超管角色，密码也不允许在这里重置（后端同样拦截） -->
            <el-button link type="primary" :disabled="row.username === BUILTIN_ADMIN" @click="handleResetPassword(row)">
              重置密码
            </el-button>
            <el-button link type="danger" :disabled="row.username === BUILTIN_ADMIN" @click="handleDelete(row)">
              删除
            </el-button>
          </template>
        </el-table-column>
      </el-table>

      <div class="pagination-bar">
        <el-pagination
          v-model:current-page="query.page"
          v-model:page-size="query.size"
          :total="total"
          :page-sizes="[10, 20, 50]"
          layout="total, sizes, prev, pager, next, jumper"
          @current-change="load"
          @size-change="handleSizeChange"
        />
      </div>
    </el-card>

    <el-dialog
      v-model="dialog.visible"
      :title="isCreate ? '新增用户' : '编辑用户'"
      width="520px"
      :close-on-click-modal="false"
      destroy-on-close
    >
      <el-alert v-if="submitError" :title="submitError" type="error" :closable="false" show-icon style="margin-bottom: 16px" />
      <el-form ref="formRef" :model="form" :rules="rules" label-width="90px">
        <!-- autocomplete：新建用户的表单要阻止浏览器把管理员已保存的登录凭据自动填进来 -->
        <el-form-item label="用户名" prop="username">
          <el-input
            v-model="form.username"
            :disabled="!isCreate"
            maxlength="30"
            placeholder="3-30 位字母、数字或下划线"
            autocomplete="off"
            name="new-username"
          />
        </el-form-item>
        <el-form-item v-if="isCreate" label="密码" prop="password">
          <el-input
            v-model="form.password"
            type="password"
            show-password
            maxlength="64"
            placeholder="6-64 位，不含空格和中文"
            autocomplete="new-password"
            name="new-password"
          />
        </el-form-item>
        <el-form-item label="昵称" prop="nickname">
          <el-input v-model="form.nickname" maxlength="30" />
        </el-form-item>
        <el-form-item label="角色" prop="roleId">
          <el-select
            v-model="form.roleId"
            placeholder="请选择角色"
            style="width: 100%"
            :disabled="!isCreate && form.username === BUILTIN_ADMIN"
          >
            <el-option
              v-for="role in roles"
              :key="role.id"
              :label="role.status === 1 ? role.roleName : `${role.roleName}（已停用）`"
              :value="role.id"
              :disabled="role.status !== 1 && role.id !== form.roleId"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="部门" prop="deptId">
          <el-tree-select
            v-model="form.deptId"
            :data="dialogDeptTree"
            node-key="id"
            :props="{ label: 'deptName', value: 'id', children: 'children', disabled: 'disabled' }"
            check-strictly
            clearable
            :render-after-expand="false"
            placeholder="请选择部门"
            style="width: 100%"
          />
          <div class="text-muted">停用部门及其下级不可新分配；编辑时可保留原部门。</div>
        </el-form-item>
        <el-form-item label="状态" prop="status">
          <el-radio-group v-model="form.status" :disabled="!isCreate && form.username === BUILTIN_ADMIN">
            <el-radio :value="1">启用</el-radio>
            <el-radio :value="0">停用</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="邮箱" prop="email">
          <el-input v-model="form.email" maxlength="100" placeholder="选填" />
        </el-form-item>
        <el-form-item label="手机号" prop="phone">
          <el-input v-model="form.phone" maxlength="11" placeholder="选填" />
        </el-form-item>
        <el-form-item label="备注" prop="remark">
          <el-input v-model="form.remark" type="textarea" :rows="2" maxlength="200" show-word-limit placeholder="选填" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog.visible = false">取消</el-button>
        <el-button type="primary" :loading="dialog.submitting" @click="submit">确定</el-button>
      </template>
    </el-dialog>
  </div>
</template>
