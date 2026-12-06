<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Plus, RefreshLeft, Search } from '@element-plus/icons-vue';

import { createRole, deleteRole, pageRoles, updateRole } from '@/api/role';

/** 与后端保持一致：内置角色不可删除、不可停用 */
const BUILTIN_ROLE = 'admin';

/* ---------- 列表与查询 ---------- */
const query = reactive({ page: 1, size: 10, keyword: '' });
const list = ref([]);
const total = ref(0);
const loading = ref(false);

async function load() {
  loading.value = true;
  try {
    const params = { page: query.page, size: query.size };
    const keyword = query.keyword.trim();
    if (keyword) params.keyword = keyword;
    const data = await pageRoles(params);
    list.value = data.list;
    total.value = data.total;
  } catch {
    // 错误提示已由 request 统一处理
  } finally {
    loading.value = false;
  }
}

function handleSearch() {
  query.page = 1;
  load();
}

function resetSearch() {
  query.keyword = '';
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
const emptyForm = () => ({ roleCode: '', roleName: '', status: 1, remark: '' });
const form = reactive(emptyForm());
const isCreate = computed(() => dialog.mode === 'create');

// 与后端校验保持一致
const rules = {
  roleCode: [
    { required: true, message: '请输入角色编码', trigger: 'blur' },
    { pattern: /^[a-z][a-z0-9_]{1,29}$/, message: '2-30 位小写字母、数字或下划线，且以字母开头', trigger: 'blur' },
  ],
  roleName: [
    { required: true, message: '请输入角色名称', trigger: 'blur' },
    { max: 50, message: '角色名称最多 50 个字符', trigger: 'blur' },
  ],
};

function openCreate() {
  Object.assign(form, emptyForm());
  dialog.mode = 'create';
  dialog.id = null;
  dialog.visible = true;
}

function openEdit(row) {
  Object.assign(form, {
    roleCode: row.roleCode,
    roleName: row.roleName || '',
    status: row.status,
    remark: row.remark || '',
  });
  dialog.mode = 'edit';
  dialog.id = row.id;
  dialog.visible = true;
}

async function submit() {
  const valid = await formRef.value.validate().catch(() => false);
  if (!valid) return;

  dialog.submitting = true;
  try {
    const payload = {
      roleCode: form.roleCode.trim(),
      roleName: form.roleName.trim(),
      status: form.status,
      remark: form.remark.trim(),
    };
    if (isCreate.value) {
      await createRole(payload);
    } else {
      await updateRole(dialog.id, payload);
    }
    ElMessage.success(isCreate.value ? '新增成功' : '保存成功');
    dialog.visible = false;
    // 列表按 id 倒序，新建的记录在第一页；停在第 2 页以上会看不到
    if (isCreate.value) query.page = 1;
    await load();
  } catch {
    // 提交失败时保留弹窗内容，便于修正后重试
  } finally {
    dialog.submitting = false;
  }
}

/* ---------- 行操作 ---------- */
// 角色没有单独的启停接口，复用编辑接口提交完整字段。
// 用 @change 而不是 before-change 落库：键盘（空格键）切换开关会绕过 before-change
async function onStatusChange(row, val) {
  try {
    await updateRole(row.id, {
      roleCode: row.roleCode,
      roleName: row.roleName,
      status: val,
      remark: row.remark || '',
    });
    ElMessage.success(val === 1 ? '已启用' : '已停用');
  } catch {
    row.status = val === 1 ? 0 : 1; // 失败时把开关弹回去（提示由 request 统一弹出）
    return;
  }
  await load();
}

async function handleDelete(row) {
  try {
    await ElMessageBox.confirm(`确定删除角色「${row.roleName}」吗？`, '删除确认', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
  } catch {
    return; // 用户取消
  }
  try {
    await deleteRole(row.id);
    ElMessage.success('删除成功');
    // 当前页只剩这一条时回退一页，避免停在空页
    if (list.value.length === 1 && query.page > 1) query.page = 1;
    await load();
  } catch {
    // 错误提示已由 request 统一处理（如「该角色下仍有用户」）
  }
}

onMounted(load);
</script>

<template>
  <div class="page">
    <el-card shadow="never" class="toolbar-card">
      <el-form inline :model="query" @submit.prevent="handleSearch">
        <el-form-item label="关键字">
          <!-- 回车由表单的隐式提交处理（@submit.prevent），再挂 keyup.enter 会触发两次查询 -->
          <el-input
            v-model="query.keyword"
            placeholder="角色编码 / 角色名称"
            clearable
            style="width: 220px"
            @clear="handleSearch"
          />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :icon="Search" @click="handleSearch">查询</el-button>
          <el-button :icon="RefreshLeft" @click="resetSearch">重置</el-button>
        </el-form-item>
      </el-form>
    </el-card>

    <el-card shadow="never">
      <div class="table-toolbar">
        <span class="table-title">角色列表</span>
        <el-button type="primary" :icon="Plus" @click="openCreate">新增角色</el-button>
      </div>

      <el-table v-loading="loading" :data="list" stripe>
        <el-table-column prop="id" label="ID" width="60" />
        <el-table-column prop="roleCode" label="角色编码" min-width="140" />
        <el-table-column prop="roleName" label="角色名称" min-width="140" />
        <el-table-column label="状态" width="76" align="center">
          <template #default="{ row }">
            <el-switch
              v-model="row.status"
              :active-value="1"
              :inactive-value="0"
              :disabled="row.roleCode === BUILTIN_ROLE"
              @change="(val) => onStatusChange(row, val)"
            />
          </template>
        </el-table-column>
        <el-table-column prop="remark" label="备注" min-width="220" show-overflow-tooltip />
        <el-table-column prop="createdAt" label="创建时间" width="160" />
        <el-table-column label="操作" width="100" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
            <el-button link type="danger" :disabled="row.roleCode === BUILTIN_ROLE" @click="handleDelete(row)">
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
      :title="isCreate ? '新增角色' : '编辑角色'"
      width="480px"
      :close-on-click-modal="false"
      destroy-on-close
    >
      <el-form ref="formRef" :model="form" :rules="rules" label-width="90px">
        <el-form-item label="角色编码" prop="roleCode">
          <el-input
            v-model="form.roleCode"
            :disabled="!isCreate"
            maxlength="30"
            placeholder="如 operator，创建后不可修改"
          />
        </el-form-item>
        <el-form-item label="角色名称" prop="roleName">
          <el-input v-model="form.roleName" maxlength="50" />
        </el-form-item>
        <el-form-item label="状态" prop="status">
          <el-radio-group v-model="form.status">
            <el-radio :value="1">启用</el-radio>
            <el-radio :value="0">停用</el-radio>
          </el-radio-group>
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
