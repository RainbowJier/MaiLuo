<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { S, activeSession, createFreeChat, setStage, switchSession } from '../store.js';
import { ENABLED_STAGES, STAGE_LABELS } from '../session-key.js';
import { themeState, toggleTheme } from '../theme.js';

const open = ref(false);
const query = ref('');
const activeIndex = ref(0);
const inputRef = ref(null);
const listRef = ref(null);

const items = computed(() => {
  const list = [];
  const current = activeSession();

  // 快捷操作
  list.push(
    {
      id: 'act:schedule', group: '工作台', title: S.scheduleOpen ? '关闭任务排期看板' : '打开任务排期看板',
      hint: '排期 · 版本 · 甘特图',
      run: () => { const next = !S.scheduleOpen; S.scheduleOpen = next; if (next) S.serverOpen = false; },
    },
    {
      id: 'act:server', group: '工作台', title: S.serverOpen ? '关闭服务器连接' : '打开服务器连接',
      hint: 'SSH · 远程终端 · AI 操作',
      run: () => { const next = !S.serverOpen; S.serverOpen = next; if (next) S.scheduleOpen = false; },
    },
    {
      id: 'act:new-req', group: '新建', title: '新建需求',
      hint: '开启五阶段研发工作流',
      run: () => {
        if (!S.config.root) { S.configOpen = true; return; }
        S.scheduleOpen = false;
        S.serverOpen = false;
        S.createOpen = true;
      },
    },
    {
      id: 'act:new-chat', group: '新建', title: '新建自由会话',
      hint: '独立 Pi 终端对话',
      run: () => {
        if (!S.config.root) { S.configOpen = true; return; }
        if (createFreeChat()) { S.scheduleOpen = false; S.serverOpen = false; }
      },
    },
    {
      id: 'act:theme', group: '界面', title: themeState.mode === 'dark' ? '切换为浅色主题（亚麻陶土）' : '切换为深色主题（暮色杏色）',
      hint: '外观主题',
      run: () => toggleTheme(),
    },
    {
      id: 'act:sidebar', group: '界面', title: S.sidebarOpen ? '收起左侧导航栏' : '展开左侧导航栏',
      hint: '侧栏布局',
      run: () => { S.sidebarOpen = !S.sidebarOpen; },
    },
    {
      id: 'act:config', group: '工作台', title: '配置项目根路径',
      hint: S.config.root || '未配置项目',
      run: () => { S.configOpen = true; },
    },
  );

  if (current && !current.freeChat) {
    list.push({
      id: 'act:terminal', group: '界面', title: S.terminalOpen ? '隐藏底部终端' : '显示底部终端',
      hint: 'Pi 原生终端',
      run: () => { S.scheduleOpen = false; S.serverOpen = false; S.terminalOpen = !S.terminalOpen; },
    });
    for (const key of ENABLED_STAGES) {
      list.push({
        id: `stage:${key}`, group: '当前需求阶段', title: `跳转到：${STAGE_LABELS[key]}`,
        hint: current.name,
        run: () => { S.scheduleOpen = false; S.serverOpen = false; setStage(key); },
      });
    }
  }

  // 全部需求与自由会话
  const groupNames = new Map(S.requirementGroups.map(g => [g.id, g.name]));
  for (const s of S.sessions) {
    const badge = s.freeChat
      ? '自由会话'
      : [groupNames.get(s.groupId), STAGE_LABELS[s.stage] || '需求讨论'].filter(Boolean).join(' · ');
    list.push({
      id: `session:${s.id}`,
      group: s.freeChat ? '自由会话' : '需求列表',
      title: s.name,
      hint: badge,
      active: !S.scheduleOpen && !S.serverOpen && s.id === S.activeId,
      run: () => { S.scheduleOpen = false; S.serverOpen = false; switchSession(s.id); },
    });
  }

  const q = query.value.trim().toLowerCase();
  if (!q) return list;
  return list.filter(item => `${item.title} ${item.hint} ${item.group}`.toLowerCase().includes(q));
});

watch(items, (next) => {
  if (activeIndex.value >= next.length) activeIndex.value = Math.max(0, next.length - 1);
});

watch(open, (isOpen) => {
  if (!isOpen) return;
  query.value = '';
  activeIndex.value = 0;
  nextTick(() => inputRef.value?.focus());
});

function close() { open.value = false; }

function choose(item) {
  if (!item) return;
  close();
  item.run();
}

function onInputKeydown(event) {
  const count = items.value.length;
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
  if (!count) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % count;
    scrollActive();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + count) % count;
    scrollActive();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    choose(items.value[activeIndex.value]);
  }
}

function scrollActive() {
  nextTick(() => {
    const el = listRef.value?.querySelector('.cp-item.is-active');
    el?.scrollIntoView({ block: 'nearest' });
  });
}

function onGlobalKeydown(event) {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    open.value = !open.value;
  }
}

function onOpenEvent() { open.value = true; }

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('mailuo:open-palette', onOpenEvent);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown);
  window.removeEventListener('mailuo:open-palette', onOpenEvent);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="cp-pop">
      <div v-if="open" class="cp-overlay" data-testid="command-palette" @click.self="close" @keydown.esc.stop.prevent="close">
        <section class="cp-dialog" role="dialog" aria-modal="true" aria-label="快捷命令面板">
          <div class="cp-search">
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
              <circle cx="9" cy="9" r="6" /><path d="m13.5 13.5 4 4" />
            </svg>
            <input ref="inputRef" v-model="query" type="text" data-testid="command-palette-input"
                   placeholder="搜索需求、自由会话、排期或快捷操作…" aria-label="搜索命令"
                   @keydown="onInputKeydown" />
            <kbd>Esc</kbd>
          </div>
          <div ref="listRef" class="cp-list" role="listbox">
            <div v-if="!items.length" class="cp-empty">没有匹配的项目或命令</div>
            <button v-for="(item, idx) in items" :key="item.id" type="button" role="option"
                    class="cp-item" :class="{ 'is-active': idx === activeIndex, 'is-current': item.active }"
                    :aria-selected="idx === activeIndex"
                    @mouseenter="activeIndex = idx" @click="choose(item)">
              <span class="cp-group">{{ item.group }}</span>
              <span class="cp-title">{{ item.title }}</span>
              <span class="cp-hint">{{ item.hint }}</span>
            </button>
          </div>
          <footer class="cp-foot">
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>Enter</kbd> 执行</span>
            <span><kbd>Ctrl</kbd>+<kbd>K</kbd> 随时唤起</span>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.cp-overlay {
  position: fixed; inset: 0; z-index: 1350;
  display: flex; justify-content: center; align-items: flex-start;
  padding: min(14vh, 110px) 16px 24px;
  background: color-mix(in srgb, var(--text-primary) 24%, transparent);
  backdrop-filter: blur(4px);
}
.cp-dialog {
  width: min(560px, 100%); max-height: min(68vh, 480px);
  display: flex; flex-direction: column; overflow: hidden;
  border-radius: 12px; border: 1px solid var(--border);
  background: var(--bg-card); color: var(--text-primary);
  box-shadow: var(--shadow-panel);
}
.cp-search {
  display: flex; align-items: center; gap: 10px;
  padding: 13px 16px; border-bottom: 1px solid var(--border-soft);
  color: var(--text-secondary);
}
.cp-search input {
  flex: 1; min-width: 0; border: 0; background: transparent;
  color: var(--text-primary); font-size: 14px; outline: none;
}
.cp-search input::placeholder { color: var(--text-secondary); }
.cp-list { flex: 1; min-height: 0; overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 2px; }
.cp-empty { padding: 28px 16px; text-align: center; font-size: 13px; color: var(--text-secondary); }
.cp-item {
  display: grid; grid-template-columns: 74px minmax(0, 1fr) auto; align-items: center; gap: 10px;
  width: 100%; padding: 9px 11px; border: 0; border-radius: 8px;
  background: transparent; color: var(--text-primary); cursor: pointer; text-align: left;
  transition: background var(--dur-fast) var(--ease-out);
}
.cp-item.is-active { background: var(--bg-hover); }
.cp-item.is-current .cp-title { color: var(--accent-dark); font-weight: 600; }
.cp-group { font-size: 11px; font-weight: 600; color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cp-title { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cp-hint { font-size: 11.5px; color: var(--text-secondary); max-width: 170px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cp-foot {
  display: flex; align-items: center; gap: 16px; padding: 9px 16px;
  border-top: 1px solid var(--border-soft); background: var(--bg-card-2);
  font-size: 11.5px; color: var(--text-secondary);
}
kbd {
  display: inline-block; padding: 1px 5px; margin-inline: 2px; border-radius: 4px;
  border: 1px solid var(--border); background: var(--bg-main);
  font: 500 10.5px/1.4 'Cascadia Code', Consolas, monospace; color: var(--text-secondary);
}
.cp-pop-enter-active, .cp-pop-leave-active { transition: opacity var(--dur-base) var(--ease-out); }
.cp-pop-enter-active .cp-dialog, .cp-pop-leave-active .cp-dialog {
  transition: transform var(--dur-base) var(--ease-out), opacity var(--dur-base) var(--ease-out);
}
.cp-pop-enter-from, .cp-pop-leave-to { opacity: 0; }
.cp-pop-enter-from .cp-dialog, .cp-pop-leave-to .cp-dialog { opacity: 0; transform: translateY(-10px) scale(0.98); }
</style>
