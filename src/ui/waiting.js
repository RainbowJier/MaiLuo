import { computed, onBeforeUnmount, ref, watch } from 'vue';

/**
 * 300ms 防闪烁延迟 + 出现后至少保持 500ms：
 * 快操作不闪加载态，慢操作不突兀跳回。
 */
export function useDelayedBusy(source, { delayMs = 300, minShowMs = 500 } = {}) {
  const visible = ref(false);
  let showTimer = null;
  let hideTimer = null;
  let shownAt = 0;

  function clearTimers() {
    if (showTimer) { clearTimeout(showTimer); showTimer = null; }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  }

  watch(source, (busy) => {
    clearTimers();
    if (busy) {
      if (visible.value) return;
      showTimer = setTimeout(() => {
        showTimer = null;
        shownAt = Date.now();
        visible.value = true;
      }, delayMs);
    } else if (visible.value) {
      const rest = Math.max(0, minShowMs - (Date.now() - shownAt));
      if (rest === 0) {
        visible.value = false;
      } else {
        hideTimer = setTimeout(() => {
          hideTimer = null;
          visible.value = false;
        }, rest);
      }
    }
  }, { immediate: true });

  onBeforeUnmount(clearTimers);
  return visible;
}

/**
 * 按钮图标旋转控制器：按下即转，至少转满一整圈（640ms）并停在整圈位置。
 */
export function useSpinnerTurn({ turnMs = 640 } = {}) {
  const spinning = ref(false);
  let startedAt = 0;
  let stopTimer = null;

  function clear() {
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
  }

  function start() {
    clear();
    if (!spinning.value) {
      startedAt = performance.now();
      spinning.value = true;
    }
  }

  function stop() {
    if (!spinning.value) return;
    clear();
    const elapsed = performance.now() - startedAt;
    const turns = Math.max(1, Math.ceil(elapsed / turnMs));
    const wait = Math.max(0, Math.round(turns * turnMs - elapsed));
    if (wait <= 12) {
      spinning.value = false;
    } else {
      stopTimer = setTimeout(() => {
        stopTimer = null;
        spinning.value = false;
      }, wait);
    }
  }

  onBeforeUnmount(clear);
  return { spinning, start, stop };
}

/**
 * 耗时任务进度计时器：0.5s 后才展开进度条，1s 后给出耗时与阶段预计提示。
 */
export function useProgressTiming(active, { showDelayMs = 500, etaDelayMs = 1000 } = {}) {
  const startedAt = ref(0);
  const elapsedMs = ref(0);
  const showBar = ref(false);
  const showEta = ref(false);
  let delayTimer = null;
  let etaTimer = null;
  let tickTimer = null;

  function stopTimers() {
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    if (etaTimer) { clearTimeout(etaTimer); etaTimer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  watch(active, (running) => {
    stopTimers();
    if (!running) {
      showBar.value = false;
      showEta.value = false;
      elapsedMs.value = 0;
      return;
    }
    startedAt.value = Date.now();
    elapsedMs.value = 0;
    delayTimer = setTimeout(() => {
      delayTimer = null;
      showBar.value = true;
    }, showDelayMs);
    etaTimer = setTimeout(() => {
      etaTimer = null;
      showEta.value = true;
    }, etaDelayMs);
    tickTimer = setInterval(() => {
      elapsedMs.value = Date.now() - startedAt.value;
    }, 500);
  }, { immediate: true });

  const elapsedText = computed(() => {
    const sec = Math.floor(elapsedMs.value / 1000);
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m ${String(s).padStart(2, '0')}s`;
  });

  onBeforeUnmount(stopTimers);
  return { showBar, showEta, elapsedMs, elapsedText };
}
