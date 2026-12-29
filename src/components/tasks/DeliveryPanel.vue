<script setup>
import { computed, ref, watch } from 'vue';
import { activeSession, copyText, persistSessions, recordRequirementVersion } from '../../store.js';

const props = defineProps({queue:Object,disabled:Boolean,active:Boolean});
const sessionId = activeSession().id;

const busy = ref('');
const error = ref('');
const view = ref(null);
const selected = ref(-1);
const patch = ref('');
const message = ref('');
const kinds = {A:'新增',D:'删除',M:'修改',T:'类型'};
const metrics = computed(()=>{
  const s = view.value.stats;
  return ['任务 '+s.done+' / '+s.total,s.checks ? '检查 '+s.passed+' / '+s.checks : '未检测到自动检查',
    '验收 '+s.accepted+' / '+s.criteria,'待处理意见 '+s.pending];
});
let generation = 0;
watch(()=>[props.active,props.disabled,props.queue.verification],()=>{
  generation++;
  view.value = null;

  busy.value = '';
  error.value = '';
  if (props.active && !props.disabled) request('inspect');
},{immediate:true});
async function request(action,index) {
  if (busy.value || props.disabled) return;
  const current = ++generation;
  busy.value = action;
  error.value = '';
  if (action==='inspect') view.value = null;
  if (action==='inspect' || action==='diff') {
    selected.value = index ?? -1;
    patch.value = '';
  }
  try {
    await persistSessions(true);
    if (current!==generation) return;
    const data = await window.api.deliverTask({action,index,sessionId,runId:props.queue.runId,
      token:view.value?.token,message:message.value});
    if (current!==generation || data.canceled) return;
    if (data.error) { error.value = data.error; return; }
    if (action==='inspect') {
      view.value = data;
      if (data.delivered && props.queue.delivery?.target===data.target) message.value = props.queue.delivery.message;
      else if (!message.value) message.value = 'feat: '+data.summary;
    } else if (action==='diff') {
      patch.value = data.patch+(data.truncated ? '\n… 内容过长，请在 Git 中查看完整差异。' : '');
    } else if (action==='describe') message.value = data.message;
    else {
      props.queue.delivery = {commit:data.commit,target:view.value.target,message:message.value,at:Date.now()};
      view.value.delivered = true;
      await persistSessions(true);
      recordRequirementVersion('已合并交付');
    }
  } catch { error.value = '交付请求失败，请刷新预检并核对 Git 状态。'; }
  finally { if (generation===current) busy.value = ''; }
}
function report(){
  const v = view.value;
  copyText(['# '+v.summary,'## 交付报告',v.branch+' → '+v.target+' @ '+v.head.slice(0,10),
    ...metrics.value, v.delivered ? '已汇入目标分支' : '尚未合并',
    ...(v.delivered ? [props.queue.delivery?.commit || ''] : v.issues),...v.conflicts,
    '## 变更文件',...v.files.map(f=>'- '+f.kind+' '+f.key),'## 提交说明',message.value].join('\n'));
}
</script>

<template>
  <section class="delivery card" data-testid="delivery">
    <div class="row">
      <h3>交付与合并</h3>
      <small v-if="queue.delivery">上次交付 · {{ queue.delivery.target }}　{{ queue.delivery.commit.slice(0,10) }}</small>
      <button v-if="error && !view" class="btn-ghost btn-sm" @click="request('inspect')">重新预检</button>
    </div>
      <p v-if="disabled">验证结束后将自动检查交付条件。</p>
      <p v-if="busy" role="status">{{ {inspect:'正在计算合并结果…',diff:'正在加载差异…',describe:'正在生成提交说明…',merge:'等待确认合并…'}[busy] }}</p>
      <p v-if="error" role="alert" class="bad">{{ error }}</p>
      <template v-if="view">
        <div class="row branches">
          <code>{{ view.branch }}</code> → <strong>{{ view.target }}</strong>
          <small>{{ view.head.slice(0,10) }}</small>
          <button class="btn-ghost btn-sm" :disabled="!!busy" @click="request('inspect')">刷新预检</button>
          <button class="btn-ghost btn-sm" @click="report">复制交付报告</button>
        </div>
        <div class="row stats"><span v-for="m in metrics" :key="m">{{ m }}</span></div>
        <p v-if="view.delivered" class="good" data-testid="delivery-success">当前分支已包含此计划。</p>
        <template v-else>
          <p v-if="view.diverged">目标分支已有其他提交。验证结果仅覆盖计划目录，合并后请重新测试。</p>
          <ul v-if="view.issues.length" class="issues" data-testid="delivery-blocked">
            <li v-for="issue in view.issues" :key="issue">{{ issue }}</li>
            <li v-for="name in view.conflicts" :key="name">{{ name }}</li>
          </ul>
          <p v-else class="good">预检通过 · 未发现合并冲突</p>
          <strong>{{ view.conflicts.length ? '计划变更' : '合并差异' }} · {{ view.files.length }} 个文件</strong>
          <div class="files">
            <button v-for="(file,i) in view.files" :key="file.key" :disabled="!!busy" :aria-pressed="selected===i"
              :data-testid="'delivery-file-'+i" @click="request('diff',i)">
              <span :class="{good:file.kind==='A',bad:file.kind==='D'}">{{ kinds[file.kind] || file.kind }}</span>
              <code>{{ file.key }}</code> ›
            </button>
          </div>
          <pre v-if="patch" data-testid="delivery-patch"><span v-for="(line,i) in patch.split('\n')" :key="i" :class="{added:line.startsWith('+'),removed:line.startsWith('-')}">{{ line || ' ' }}</span></pre>
          <div class="row">
            <label for="delivery-message">合并提交说明</label>
            <button class="btn-ghost btn-sm" data-testid="delivery-ai" :disabled="!!busy" @click="request('describe')">AI 生成说明</button>
          </div>
          <textarea id="delivery-message" v-model="message" rows="2" maxlength="2000" :disabled="!!busy"></textarea>
          <div class="row">
            <small>AI 仅接收需求名称和文件清单。合并会更新本地目标分支，不推送远端。</small>
            <button class="btn-primary btn-sm" :disabled="!!busy || !!view.issues.length || !message.trim()" data-testid="delivery-merge" @click="request('merge')">合并到 {{ view.target }}</button>
          </div>
        </template>
      </template>
  </section>
</template>

<style scoped>
.delivery { flex:none; padding:16px 20px; display:grid; grid-template-columns:minmax(0,1fr); gap:12px; font-size:13px; overflow-wrap:anywhere; box-shadow:none; }
.row,.files button { display:flex; align-items:center; flex-wrap:wrap; gap:10px; }
h3,label,.row small { margin-right:auto; }
small,.stats { color:var(--text-secondary); font-size:12px; font-variant-numeric:tabular-nums; }
.branches { padding-top:10px; border-top:1px solid var(--border-soft); }
.stats { gap:12px 24px; }
.issues { padding:10px 12px 10px 28px; background:var(--surface-subtle); border:1px solid color-mix(in srgb, var(--amber) 30%, var(--border-soft)); border-left:2.5px solid var(--amber); border-radius:var(--radius-control); line-height:1.75; color:var(--text-primary); }
.files,pre { max-height:240px; overflow:auto; background:var(--surface-subtle); border:1px solid var(--border-hairline); border-radius:var(--radius-control); }
.files button { width:100%; padding:8px 12px; border:none; background:none; color:inherit; cursor:pointer; text-align:left; transition:background var(--dur-fast) var(--ease-out); }
.files button:hover { background:var(--bg-hover); }
.files button[aria-pressed=true] { background:var(--accent-soft); box-shadow:inset 2.5px 0 var(--accent); }
.files code { flex:1; min-width:0; font-family:var(--font-mono); font-size:12px; }
.good { color:var(--green); }
.bad { color:var(--red); }
pre { white-space:pre-wrap; font:12px/1.7 var(--font-mono); }
pre span { display:block; padding:0 12px; }
.added { background:var(--green-soft); }
.removed { background:var(--red-soft); }
textarea { padding:9px 11px; border:1px solid var(--border); border-radius:var(--radius-control); background:var(--bg-main); color:var(--text-primary); resize:vertical; font:inherit; transition:border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out); }
textarea:focus { outline:none; border-color:var(--accent); box-shadow:0 0 0 2.5px var(--focus-ring); }
</style>
