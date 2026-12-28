<script setup>
import { ref, watch } from 'vue';
import AppSelect from '../AppSelect.vue';

const TARGET_OPTIONS = [
  { value: 'example', label: '示例值' },
  { value: 'rule', label: '规则整行' },
];

const props = defineProps({ findings: { type: Array, required: true }, ignored: { type: Array, default: () => [] } });
const emit = defineEmits(['close', 'locate', 'apply', 'ignore', 'restore']);
const customId = ref('');
const customTarget = ref('example');
const customText = ref('');
function editCustom(finding, target = 'example') {
  customId.value = finding.id;
  customTarget.value = target;
  customText.value = target === 'rule' ? finding.rule.text : finding.value;
}
function applyCustom(finding) {
  emit('apply', finding, customTarget.value, customText.value);
  customId.value = '';
}
watch(() => props.findings, () => { customId.value = ''; });
</script>

<template>
  <aside class="requirement-check" data-testid="requirement-check-panel" aria-label="需求一致性检查">
    <header>
      <div><strong>需求一致性检查</strong><p>检查明确的编码规则与预期成功的验收输入，其他内容仍需人工核对。</p></div>
      <button type="button" class="dc-tool" data-testid="requirement-check-close" aria-label="关闭一致性检查" @click="emit('close')">关闭</button>
    </header>
    <p v-if="!findings.length" data-testid="requirement-check-empty">未发现可识别的冲突。</p>
    <article v-for="finding in findings" :key="finding.id" class="finding" data-testid="requirement-check-finding">
      <div class="finding-title"><strong>{{ finding.field }}：{{ finding.problems.join('、') }}</strong><span v-if="ignored.includes(finding.id)">本次已忽略</span></div>
      <p>规则 · {{ finding.rule.section }} · 第 {{ finding.rule.line }} 行</p>
      <button type="button" class="evidence" data-testid="requirement-check-locate-rule" @click="emit('locate', finding.rule)">{{ finding.rule.text }}</button>
      <p>验收输入 · {{ finding.example.section }} · 第 {{ finding.example.line }} 行</p>
      <button type="button" class="evidence" data-testid="requirement-check-locate-example" @click="emit('locate', finding.example)">{{ finding.example.text }}</button>
      <div v-if="!ignored.includes(finding.id)" class="actions">
        <button v-if="finding.replacement" type="button" class="btn-secondary" data-testid="requirement-check-replace" @click="emit('apply', finding, 'example', finding.replacement)">替换示例为 {{ finding.replacement }}</button>
        <button v-if="finding.relaxedRule" type="button" class="btn-secondary" data-testid="requirement-check-relax" @click="emit('apply', finding, 'rule', finding.relaxedRule)">放宽规则：允许连字符</button>
        <button type="button" class="dc-tool" data-testid="requirement-check-custom" @click="editCustom(finding)">自定义修改</button>
        <button type="button" class="dc-tool" data-testid="requirement-check-ignore" @click="emit('ignore', finding.id)">暂时忽略</button>
      </div>
      <button v-else type="button" class="dc-tool" data-testid="requirement-check-restore" @click="emit('restore', finding.id)">恢复检查</button>
      <div v-if="customId === finding.id && !ignored.includes(finding.id)" class="custom">
        <label>修改位置
          <AppSelect v-model="customTarget" block size="sm" test-id="requirement-check-custom-target" aria-label="修改位置"
                     :options="TARGET_OPTIONS" @change="val => editCustom(finding, val)" />
        </label>
        <label>替换内容<textarea v-model="customText" data-testid="requirement-check-custom-input" rows="2"></textarea></label>
        <div class="actions"><button type="button" class="btn-primary" data-testid="requirement-check-custom-apply" :disabled="!customText.trim()" @click="applyCustom(finding)">应用修改</button><button type="button" class="dc-tool" @click="customId = ''">取消</button></div>
      </div>
    </article>
  </aside>
</template>

<style scoped>
.requirement-check { flex: 0 1 auto; min-height: 0; max-height: 48%; overflow: auto; padding: 14px var(--dc-pad, 18px); border-top: 1px solid var(--border-soft); background: var(--bg-card); font-size: 12.5px; }
header, .finding-title, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
header { justify-content: space-between; align-items: flex-start; }
header p, .finding p { margin: 5px 0; color: var(--dc-muted); }
.finding { border-top: 1px solid var(--border-soft); padding: 10px 0; }
.finding-title { justify-content: space-between; }
.evidence { display: block; width: 100%; text-align: left; white-space: pre-wrap; overflow-wrap: anywhere; padding: 7px; border: 1px solid var(--border); border-radius: 5px; background: var(--bg-sidebar); color: inherit; cursor: pointer; }
.actions { margin-top: 9px; }
.custom { display: grid; gap: 8px; margin-top: 10px; }
.custom label { display: grid; gap: 4px; }
.custom textarea, .custom select { width: 100%; color: inherit; background: var(--bg-card); border: 1px solid var(--border); border-radius: 5px; padding: 6px; }
</style>
