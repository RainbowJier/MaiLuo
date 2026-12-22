<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Plus, RefreshLeft, Search } from '@element-plus/icons-vue';

import {
  changeDepartmentStatus,
  createDepartment,
  deleteDepartment,
  getDepartmentTree,
  updateDepartment,
} from '@/api/department';

/* ---------- 树工具 ---------- */
function sortTree(nodes) {
  if (!Array.isArray(nodes)) return [];
  return [...nodes]
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
    .map((node) => ({
      ...node,
      children: node.children?.length ? sortTree(node.children) : [],
    }));
}

function buildNameMap(nodes, map = new Map()) {
  if (!Array.isArray(nodes)) return map;
  for (const node of nodes) {
    map.set(node.id, node.deptName);
    if (node.children?.length) buildNameMap(node.children, map);
  }
  return map;
}

/** 过滤自身及所有子孙节点，防止选择自身或下级作为上级部门形成循环层级 */
function filterOutSubtree(nodes, excludeId) {
  if (!Array.isArray(nodes)) return [];
  const result = [];
  for (const node of nodes) {
    if (node.id === excludeId) continue;
    const item = { ...node };
    if (node.children?.length) {
      item.children = filterOutSubtree(node.children, excludeId);
    } else {
      item.children = [];
    }
    result.push(item);
  }
  return result;
}

/** 检查 targetId 是否为 rootId 自身或其子孙节点 */
function isInSubtree(nodes, rootId, targetId) {
  if (!rootId || !targetId) return false;
  if (rootId === targetId) return true;
  const findNode = (list, id) => {
    for (const node of list || []) {
      if (node.id === id) return node;
      const found = findNode(node.children, id);
      if (found) return found;
    }
    return null;
  };
  const root = findNode(nodes, rootId);
  if (!root) return false;
  return Boolean(findNode(root.children, targetId));
}

/* ---------- 列表与查询 ---------- */
const query = reactive({ keyword: '', status: '' });
const treeData = ref([]);
const allTree = ref([]);
const loading = ref(false);

const deptNameMap = computed(() => {
  const map = buildNameMap(allTree.value);
  return buildNameMap(treeData.value, map);
});

function getParentName(row) {
  if (row.parentName) return row.parentName;
  if (!row.parentId) return '';
  return deptNameMap.value.get(row.parentId) || '';
}

async function load() {
  loading.value = true;
  try {
    const params = {};
    const keyword = query.keyword.trim();
    if (keyword) params.keyword = keyword;
    if (query.status !== '' && query.status != null) params.status = query.status;
    const data = await getDepartmentTree(params);
    const sorted = sortTree(Array.isArray(data) ? data : data?.list || []);
    treeData.value = sorted;
    // 无筛选条件时同步更新完整树缓存，供上级部门选择器与名称映射复用
    if (!keyword && (query.status === '' || query.status == null)) {
      allTree.value = sorted;
    }
  } catch {
    // 错误提示已由 request 统一处理
  } finally {
    loading.value = false;
  }
}

async function loadAllTree() {
  try {
    const data = await getDepartmentTree();
    allTree.value = sortTree(Array.isArray(data) ? data : data?.list || []);
  } catch {
    // 错误提示已由 request 统一处理
  }
}

function handleSearch() {
  load();
}

function resetSearch() {
  query.keyword = '';
  query.status = '';
  load();
}

/* ---------- 新增 / 编辑弹窗 ---------- */
const dialog = reactive({ visible: false, mode: 'create', id: null, submitting: false });
const formRef = ref();
const submitError = ref('');
const emptyForm = () => ({
  deptCode: '',
  deptName: '',
  parentId: null,
  sort: 0,
  status: 1,
  remark: '',
});
const form = reactive(emptyForm());
const isCreate = computed(() => dialog.mode === 'create');

const parentOptions = computed(() =>
  isCreate.value ? allTree.value : filterOutSubtree(allTree.value, dialog.id),
);

// 与后端校验保持一致
const rules = {
  deptCode: [
    { required: true, message: '请输入部门编码', trigger: 'blur' },
    {
      pattern: /^[a-z][a-z0-9_]{1,29}$/,
      message: '2-30 位小写字母、数字或下划线，且以字母开头',
      trigger: 'blur',
    },
  ],
  deptName: [
    { required: true, message: '请输入部门名称', trigger: 'blur' },
    { max: 50, message: '部门名称最多 50 个字符', trigger: 'blur' },
  ],
  remark: [{ max: 200, message: '备注最多 200 个字符', trigger: 'blur' }],
};

async function ensureFullTree() {
  const hasFilter = Boolean(query.keyword.trim()) || (query.status !== '' && query.status != null);
  if (hasFilter || !allTree.value.length) {
    await loadAllTree();
  }
}

async function openCreate() {
  await ensureFullTree();
  submitError.value = '';
  Object.assign(form, emptyForm());
  dialog.mode = 'create';
  dialog.id = null;
  dialog.visible = true;
}

async function openEdit(row) {
  await ensureFullTree();
  submitError.value = '';
  Object.assign(form, {
    deptCode: row.deptCode,
    deptName: row.deptName || '',
    parentId: row.parentId ?? null,
    sort: row.sort ?? 0,
    status: row.status,
    remark: row.remark || '',
  });
  dialog.mode = 'edit';
  dialog.id = row.id;
  dialog.visible = true;
}

async function submit() {
  submitError.value = '';
  const valid = await formRef.value.validate().catch(() => false);
  if (!valid) return;

  if (!isCreate.value && form.parentId != null && isInSubtree(allTree.value, dialog.id, form.parentId)) {
    submitError.value = '不能选择当前部门或其下级部门作为上级部门';
    return;
  }

  dialog.submitting = true;
  try {
    const payload = {
      deptCode: form.deptCode.trim(),
      deptName: form.deptName.trim(),
      parentId: form.parentId ?? null,
      sort: form.sort ?? 0,
      status: form.status,
      remark: form.remark.trim(),
    };
    if (isCreate.value) {
      await createDepartment(payload);
    } else {
      await updateDepartment(dialog.id, payload);
    }
    ElMessage.success(isCreate.value ? '新增成功' : '保存成功');
    dialog.visible = false;
    await load();
    if (query.keyword.trim() || (query.status !== '' && query.status != null)) {
      await loadAllTree();
    }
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
    await changeDepartmentStatus(row.id, val);
    ElMessage.success(val === 1 ? '已启用' : '已停用');
  } catch {
    row.status = val === 1 ? 0 : 1; // 失败时把开关弹回去（提示由 request 统一弹出）
    return;
  }
  await load();
}

async function handleDelete(row) {
  try {
    await ElMessageBox.confirm(`确定删除部门「${row.deptName}」吗？`, '删除确认', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
  } catch {
    return; // 用户取消
  }
  try {
    await deleteDepartment(row.id);
    ElMessage.success('删除成功');
    await load();
    if (query.keyword.trim() || (query.status !== '' && query.status != null)) {
      await loadAllTree();
    }
  } catch {
    // 错误提示已由 request 统一处理（如 409「该部门下仍有用户，无法删除」或「该部门下仍有下级部门，无法删除」）
  }
}

onMounted(load);
</script>

<template>
  <div class="page">
    <el-card shadow="never" class="toolbar-card">
      <el-form inline :model="query" @submit.prevent="handleSearch">
        <el-form-item label="关键字">
          <el-input
            v-model="query.keyword"
            placeholder="部门名称 / 部门编码"
            clearable
            style="width: 220px"
            @keydown.enter.prevent="handleSearch"
            @clear="handleSearch"
          />
        </el-form-item>
        <el-form-item label="状态">
          <el-select
            v-model="query.status"
            placeholder="全部"
            clearable
            style="width: 120px"
            @change="handleSearch"
            @clear="handleSearch"
          >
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
        <span class="table-title">部门列表</span>
        <el-button type="primary" :icon="Plus" @click="openCreate">新增部门</el-button>
      </div>

      <el-table
        v-loading="loading"
        :data="treeData"
        row-key="id"
        :tree-props="{ children: 'children' }"
        default-expand-all
        empty-text="暂无部门数据"
        stripe
      >
        <el-table-column prop="deptName" label="部门名称" min-width="200" />
        <el-table-column prop="deptCode" label="部门编码" min-width="140" />
        <el-table-column label="上级部门" min-width="140">
          <template #default="{ row }">
            <span v-if="getParentName(row)">{{ getParentName(row) }}</span>
            <span v-else class="text-muted">顶级部门</span>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="76" align="center">
          <template #default="{ row }">
            <el-switch
              v-model="row.status"
              :active-value="1"
              :inactive-value="0"
              @change="(val) => onStatusChange(row, val)"
            />
          </template>
        </el-table-column>
        <el-table-column prop="sort" label="排序号" width="80" align="center" />
        <el-table-column prop="remark" label="备注" min-width="200" show-overflow-tooltip />
        <el-table-column prop="createdAt" label="创建时间" width="160" />
        <el-table-column label="操作" width="100" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
            <el-button link type="danger" @click="handleDelete(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog
      v-model="dialog.visible"
      :title="isCreate ? '新增部门' : '编辑部门'"
      width="480px"
      :close-on-click-modal="false"
      destroy-on-close
    >
      <el-alert v-if="submitError" :title="submitError" type="error" :closable="false" show-icon style="margin-bottom: 16px" />
      <el-form ref="formRef" :model="form" :rules="rules" label-width="90px">
        <el-form-item label="上级部门" prop="parentId">
          <el-tree-select
            v-model="form.parentId"
            :data="parentOptions"
            node-key="id"
            :props="{ label: 'deptName', value: 'id', children: 'children' }"
            check-strictly
            clearable
            :render-after-expand="false"
            placeholder="顶级部门（不选则为顶级）"
            style="width: 100%"
          />
          <div v-if="!isCreate" class="text-muted">不能选择当前部门或其下级部门作为上级部门。</div>
        </el-form-item>
        <el-form-item label="部门编码" prop="deptCode">
          <el-input
            v-model="form.deptCode"
            :disabled="!isCreate"
            maxlength="30"
            placeholder="如 sales，创建后不可修改"
          />
        </el-form-item>
        <el-form-item label="部门名称" prop="deptName">
          <el-input v-model="form.deptName" maxlength="50" placeholder="请输入部门名称" />
        </el-form-item>
        <el-form-item label="排序号" prop="sort">
          <el-input-number v-model="form.sort" :min="0" :precision="0" controls-position="right" style="width: 160px" />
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
