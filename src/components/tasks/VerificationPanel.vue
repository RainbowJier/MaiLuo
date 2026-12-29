<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue';
import { activeSession, persistSessions, copyText } from '../../store.js';

const props = defineProps({queue:Object,tasks:Array,active:Boolean});
const emit = defineEmits(['busy']);
const sessionId = activeSession().id;

const items = ref([]);
const busy = ref('');
const error = ref('');
const labels = {passed:'通过',skipped:'未运行测试',failed:'失败',timeout:'超时',canceled:'已取消',waiting:'待运行'};
const report = computed(()=>props.queue.verification || {results:{},accepted:[]});
const done = computed(()=>new Set(props.queue.tasks.filter(t=>t.status==='done').map(t=>t.taskId)));
const criteria = computed(()=>props.tasks.flatMap(t=>(t.accept || []).map((text,i)=>({
  key:JSON.stringify([t.id,i,text]),id:t.id,text,
}))));
const accepted = computed(()=>criteria.value.filter(c=>report.value.accepted.includes(c.key)).length);
const result = item => {
  const entry = report.value.results[item.id];
  return entry?.dir === item.dir && entry.command === item.command ? entry : null;
};
const status = item => labels[result(item)?.status] || labels.waiting;
let requestId = '';
let stopped = false;
let disposed = false;
function save(data) {
  props.queue.verification = data;
  return persistSessions(true);
}
function tick(key,checked) {
  const keys = new Set(report.value.accepted);
  if (checked) keys.add(key);
  else keys.delete(key);
  save({...report.value,accepted:[...keys]});
}
function cancel() {
  stopped = true;
  if (requestId) window.api.cancelVerify(requestId).catch(()=>{});
}
onBeforeUnmount(()=>{ disposed = true; cancel(); emit('busy',false); });

async function execute(action,selection = []) {
  if (busy.value) return;
  stopped = false;
  error.value = '';
  busy.value = action;
  emit('busy',true);
  try {
    await persistSessions(true);
    for (const item of selection.length ? selection : [{}]) {
      if (stopped) break;
      requestId = crypto.randomUUID();
      busy.value = action === 'run' ? item.id : action;
      const response = await window.api.verifyTask({sessionId,runId:props.queue.runId,requestId,
        action,id:item.id,dir:item.dir,command:item.command});
      if (disposed) return;
      if (response.error && !stopped) { error.value = response.error; break; }
      if (action === 'list') {
        items.value = response.items || [];
      } else if (action === 'analyze') {
        if (!stopped) {
          result(item).analysis = response.analysis;
          await persistSessions(true);
        }
      } else {
        const entry = {ms:0,...response,at:Date.now(),command:item.command,dir:item.dir};
        if (stopped) entry.status = 'canceled';
        await save({...report.value,results:{...report.value.results,[item.id]:entry}});
      }
    }
  } catch {
    if (!disposed) error.value = '验证请求失败，请检查应用和计划目录。';
  } finally {
    requestId = '';
    busy.value = '';
    emit('busy',false);
  }
}
function refresh(){
  if (!busy.value) { items.value = []; execute('list'); }
}
watch(()=>props.active,active=>{ if (active) refresh(); },{immediate:true});
function copyReport() {
  copyText(['# 验收报告 · '+props.queue.workspace.branch,
    '已汇总任务 '+done.value.size+' / '+props.tasks.length,
    '## 最近运行记录',
    ...items.value.map(item=>{
      const r = result(item);
      return '- '+item.label+' · '+item.command+' · '+status(item)+(r ? ' · '+new Date(r.at).toLocaleString() : '')+
        (r?.analysis ? '\n'+r.analysis : '');
    }),
    '## 人工验收',
    ...criteria.value.map(c=>'- ['+(report.value.accepted.includes(c.key)?'x':' ')+'] '+c.id+' '+c.text),
  ].join('\n'));
}
</script>

<template>
  <section class="verify card" data-testid="verification">
    <div class="bar">
      <h3>验证中心</h3>
      <span class="im-count">人工验收 {{ accepted }} / {{ criteria.length }}</span>
      <span v-if="busy" role="status">{{ busy==='list' ? '正在识别项目…' : busy==='analyze' ? '正在分析日志…' : '正在验证…' }}</span>
      <button v-if="busy" class="btn-ghost btn-sm" data-testid="verify-stop" @click="cancel">停止</button>
      <button v-if="!busy" class="btn-ghost btn-sm" @click="refresh">重新识别</button>
    </div>

      <p>仅验证计划工作目录，含未提交的修复。运行将执行项目脚本，请确认代码可信。切换子页可继续验证，离开功能实现会停止。</p>
      <p v-if="done.size < tasks.length" class="im-error">仍有任务未汇总，以下结果仅覆盖当前计划目录。</p>
      <p v-if="error" class="im-error" role="alert">{{ error }}</p>
      <div class="bar">
        <strong>自动检查 · 最近一次运行</strong>
        <button class="btn-ghost btn-sm" :disabled="!!busy" @click="copyReport">复制验收报告</button>
        <button class="btn-primary btn-sm" data-testid="verify-run" :disabled="!!busy || !items.length" @click="execute('run',items)">运行全部检查</button>
      </div>
      <p v-if="!busy && !items.length && !error">未检测到 npm build、test 脚本或 Maven 项目。</p>
      <p v-if="items.some(i=>i.id==='build') && !items.some(i=>i.id==='test')">未定义 npm test 脚本，前端仅检查构建。</p>
      <article v-for="item in items" :key="item.id">
        <div class="bar">
          <strong>{{ item.label }}</strong>
          <code>{{ item.dir }} · {{ item.command }}</code>
          <small v-if="result(item)">{{ new Date(result(item).at).toLocaleString() }} · {{ (result(item).ms/1000).toFixed(1) }} 秒</small>
          <b :class="result(item)?.status" :data-testid="'verify-status-'+item.id">{{ busy===item.id ? '运行中' : status(item) }}</b>
          <button class="btn-ghost btn-sm" :disabled="!!busy" :data-testid="'verify-one-'+item.id" @click="execute('run',[item])">{{ result(item) ? '重新运行' : '运行' }}</button>
        </div>
        <details v-if="result(item)" :key="result(item).at" :open="['failed','timeout'].includes(result(item).status)">
          <summary>查看日志 · 退出码 {{ result(item).code ?? '—' }}</summary>
          <pre>{{ result(item).log || '无输出' }}</pre>
          <template v-if="result(item).log && ['failed','timeout'].includes(result(item).status)">
            <p>请先检查上方日志。点击分析会将显示的日志发送给配置的 Pi 模型。</p>
            <button class="btn-ghost btn-sm" :disabled="!!busy" data-testid="verify-analyze" @click="execute('analyze',[item])">AI 分析失败原因</button>
            <p v-if="result(item).analysis" data-testid="verify-advice">{{ result(item).analysis }}</p>
          </template>
        </details>
      </article>
      <p>仅列出已识别的命令，每项限时 5 分钟。日志保留末尾 12,000 字符。外部修改后请重新运行。</p>
      <details>
        <summary data-testid="verify-criteria">逐项验收 · {{ accepted }} / {{ criteria.length }}</summary>
        <label v-for="c in criteria" :key="c.key">
          <input type="checkbox" :disabled="!done.has(c.id) || !!busy" :checked="report.accepted.includes(c.key)" @change="tick(c.key,$event.target.checked)" />
          <code>{{ c.id }}</code> {{ c.text }} {{ done.has(c.id) ? '' : '（未汇总）' }}
        </label>
      </details>
  </section>
</template>

<style scoped>
.verify { flex:none; padding:16px 20px; font-size:13px; overflow-wrap:anywhere; box-shadow:none; }
.bar,label { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
.bar > :first-child { margin-right:auto; }
.bar code { flex:1 1 155px; min-width:0; font-family:var(--font-mono); font-size:12px; }
p,small,code { color:var(--text-secondary); }
p { margin:10px 0; line-height:1.65; white-space:pre-wrap; }
article { border-bottom:1px solid var(--border-soft); padding:10px 0; }
summary,label { cursor:pointer; padding:7px 0; }
pre { white-space:pre-wrap; overflow:auto; max-height:190px; padding:11px 12px; background:var(--surface-subtle); border:1px solid var(--border-hairline); border-radius:var(--radius-control); font:12px/1.6 var(--font-mono); }
.passed { color:var(--green); }
.failed,.timeout { color:var(--red); }
input { accent-color:var(--accent); }
</style>
