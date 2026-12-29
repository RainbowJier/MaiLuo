<script setup>
import { nextTick, ref, watch } from 'vue';
import { confirmState, resolveConfirm } from '../ui/confirm.js';

const cancelBtn = ref(null);
const confirmBtn = ref(null);

watch(() => confirmState.open, (open) => {
  if (!open) return;
  nextTick(() => {
    (confirmState.danger ? cancelBtn.value : confirmBtn.value)?.focus();
  });
});

function onKeydown(event) {
  if (!confirmState.open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    resolveConfirm(false);
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="confirm-pop">
      <div v-if="confirmState.open" class="confirm-overlay" data-testid="confirm-dialog"
           @click.self="resolveConfirm(false)" @keydown="onKeydown">
        <section class="confirm-card" role="alertdialog" aria-modal="true"
                 aria-labelledby="confirm-dialog-title" aria-describedby="confirm-dialog-desc">
          <header class="confirm-head">
            <span class="confirm-icon" :class="{ danger: confirmState.danger }" aria-hidden="true">
              <svg v-if="confirmState.danger" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10 3.2 2.4 16.5h15.2L10 3.2ZM10 8v4m0 2.8v.2" />
              </svg>
              <svg v-else width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="10" cy="10" r="7.5" /><path d="M10 9v4.2M10 6.5v.3" />
              </svg>
            </span>
            <h3 id="confirm-dialog-title">{{ confirmState.title }}</h3>
          </header>
          <p id="confirm-dialog-desc" class="confirm-message">{{ confirmState.message }}</p>
          <footer class="confirm-actions">
            <button ref="cancelBtn" type="button" class="btn-tertiary" data-testid="confirm-cancel" @click="resolveConfirm(false)">
              {{ confirmState.cancelText }}
            </button>
            <button ref="confirmBtn" type="button" :class="confirmState.danger ? 'btn-danger' : 'btn-primary'"
                    data-testid="confirm-ok" @click="resolveConfirm(true)">
              {{ confirmState.confirmText }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.confirm-overlay {
  position: fixed; inset: 0; z-index: 1400;
  display: grid; place-items: center; padding: 20px;
  background: var(--backdrop);
}
.confirm-card {
  width: min(416px, 100%); padding: 20px 22px 18px;
  border-radius: var(--radius-card); border: 1px solid var(--border);
  background: var(--bg-card); color: var(--text-primary);
  box-shadow: var(--shadow-panel);
  display: flex; flex-direction: column; gap: 10px;
}
.confirm-head { display: flex; align-items: center; gap: 10px; }
.confirm-head h3 { font-size: 15px; font-weight: 650; letter-spacing: -0.01em; line-height: 1.3; margin: 0; }
.confirm-icon {
  display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: var(--radius-sm);
  background: var(--accent-soft); color: var(--accent-dark);
}
.confirm-icon.danger { background: var(--red-soft); color: var(--red); }
.confirm-message {
  font-size: 13px; line-height: 1.65; color: var(--text-secondary);
  white-space: pre-line; overflow-wrap: anywhere;
}
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; padding-top: 12px; border-top: 1px solid var(--border-soft); }
.confirm-pop-enter-active, .confirm-pop-leave-active { transition: opacity var(--dur-base) var(--ease-out); }
.confirm-pop-enter-active .confirm-card, .confirm-pop-leave-active .confirm-card {
  transition: transform var(--dur-base) var(--ease-out), opacity var(--dur-base) var(--ease-out);
}
.confirm-pop-enter-from, .confirm-pop-leave-to { opacity: 0; }
.confirm-pop-enter-from .confirm-card, .confirm-pop-leave-to .confirm-card {
  opacity: 0; transform: translateY(6px) scale(0.985);
}
</style>
