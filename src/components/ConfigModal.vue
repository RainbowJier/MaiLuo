<template>
  <div v-if="S.configOpen" class="modal-overlay" @click.self="S.configOpen = false">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="config-modal-title" @keydown.esc.stop="S.configOpen = false">
      <div class="modal-header">
        <h2 id="config-modal-title">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M2.5 5.5c0-.6.4-1 1-1h4l1.5 2h7.5c.6 0 1 .4 1 1v7c0 .6-.4 1-1 1h-13c-.6 0-1-.4-1-1v-9z"/>
          </svg>
          项目配置
        </h2>
        <button type="button" class="modal-close" title="关闭 (Esc)" aria-label="关闭" @click="S.configOpen = false">✕</button>
      </div>
      <div class="modal-body">
        <div class="config-group">
          <label for="cfg-root">项目根路径（包含前后端代码的文件夹）</label>
          <div class="input-with-btn">
            <input id="cfg-root" ref="rootInput" v-model="form.root" type="text" placeholder="D:\Projects\my-app"
                   @change="onRootChange" @keydown.enter="onEnter" />
            <button type="button" class="btn-secondary" @click="browse('root')">浏览</button>
          </div>
          <div v-if="detected" class="detect-tip">
            自动探测：前端 <b>{{ detected.frontend || '未识别' }}</b> · 后端 <b>{{ detected.backend || '未识别' }}</b>
          </div>
        </div>
        <div class="config-group">
          <label for="cfg-frontend">前端项目路径（相对根路径，留空则自动探测）</label>
          <div class="input-with-btn">
            <input id="cfg-frontend" v-model="form.frontend" type="text" placeholder="例：frontend / web / admin" @keydown.enter="onEnter" />
            <button type="button" class="btn-secondary" @click="browse('frontend')">浏览</button>
          </div>
        </div>
        <div class="config-group">
          <label for="cfg-backend">后端项目路径（相对根路径，留空则自动探测）</label>
          <div class="input-with-btn">
            <input id="cfg-backend" v-model="form.backend" type="text" placeholder="例：backend / server / api" @keydown.enter="onEnter" />
            <button type="button" class="btn-secondary" @click="browse('backend')">浏览</button>
          </div>
        </div>
        <div class="modal-note">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <circle cx="8" cy="8" r="6.2"/><path d="M8 7.5v3.5M8 5.2v.6"/>
          </svg>
          <span>终端面板运行的是本机 Claude Code 原生界面（斜杠命令、/model、快捷键全部原生可用），以最高权限直跑不逐项确认。每个需求工作流固定一份独立会话。使用本机 Claude Code 登录状态{{ S.claudeOk ? '' : '；⚠ 未检测到 claude CLI，请先安装' }}。</span>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn-ghost" @click="S.configOpen = false">取消</button>
        <button type="button" class="btn-primary" style="padding:9px 22px" @click="save">保存配置</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { nextTick, ref, reactive, watch } from 'vue';
import { S, saveConfigFlow, showToast } from '../store.js';

const form = reactive({ root: '', frontend: '', backend: '' });
const detected = ref(null);
const rootInput = ref(null);
let detectSeq = 0;

watch(() => S.configOpen, (open) => {
  if (!open) return;
  form.root = S.config.root;
  form.frontend = S.config.frontend;
  form.backend = S.config.backend;
  detected.value = null;
  if (form.root) void onRootChange();
  nextTick(() => rootInput.value?.focus());
});

/** 计算子目录相对根路径的路径：按路径边界比较（兼容 Windows 大小写和斜杠），越界返回 null。 */
function relativeSubdir(root, target) {
  const norm = p => String(p || '').trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  const r = norm(root), t = norm(target);
  if (!r || !t) return null;
  const rCmp = r.toLowerCase(), tCmp = t.toLowerCase();
  if (tCmp === rCmp) return '.';
  if (tCmp.startsWith(`${rCmp}/`)) return t.slice(r.length + 1);
  return null;
}

async function onRootChange() {
  const seq = ++detectSeq;
  const root = form.root.trim();
  if (!root) { detected.value = null; return; }
  try {
    const result = await window.api.detectProjects(root);
    if (seq !== detectSeq || !S.configOpen) return;
    detected.value = result;
    if (!form.frontend && result?.frontend) form.frontend = result.frontend;
    if (!form.backend && result?.backend) form.backend = result.backend;
  } catch {
    if (seq === detectSeq) detected.value = null;
  }
}

async function browse(field) {
  if (field === 'root') {
    const dir = await window.api.selectFolder();
    if (dir) { form.root = dir; await onRootChange(); }
    return;
  }
  if (!form.root.trim()) {
    showToast('请先选择项目根路径');
    return;
  }
  const dir = await window.api.selectFolder();
  if (!dir) return;
  const rel = relativeSubdir(form.root, dir);
  if (rel == null) {
    showToast('请选择项目根路径下的子目录');
    return;
  }
  form[field] = rel;
}

function onEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void save();
}

async function save() {
  const root = form.root.trim();
  if (!root) {
    showToast('请先填写或选择项目根路径');
    rootInput.value?.focus();
    return;
  }
  await saveConfigFlow({ root, frontend: form.frontend.trim(), backend: form.backend.trim() });
}
</script>
