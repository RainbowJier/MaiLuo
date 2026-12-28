import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

/**
 * 共享滑行指示器：测量当前激活 Tab 的相对位置与宽度，
 * 通过单一指示条平滑滑行到目标项，替代各自原地伸缩的断续过渡。
 */
export function useSlidingIndicator(containerRef, activeSelector, deps) {
  const style = ref({ '--ind-x': '0px', '--ind-w': '0px', '--ind-o': '0' });
  const ready = ref(false);
  let observer = null;
  let raf = 0;

  function applyVars(root, x, w, o) {
    style.value = { '--ind-x': x, '--ind-w': w, '--ind-o': o };
    if (root) {
      root.style.setProperty('--ind-x', x);
      root.style.setProperty('--ind-w', w);
      root.style.setProperty('--ind-o', o);
    }
  }

  function measure() {
    const root = containerRef.value;
    if (!root) return;
    const active = root.querySelector(activeSelector);
    if (!active) {
      applyVars(root, '0px', '0px', '0');
      return;
    }
    const left = active.offsetLeft;
    const width = active.offsetWidth;
    applyVars(root, `${Math.round(left)}px`, `${Math.round(width)}px`, width > 0 ? '1' : '0');
    if (!ready.value && width > 0) {
      raf = requestAnimationFrame(() => { ready.value = true; });
    }
  }

  function schedule() {
    void nextTick(() => measure());
  }

  watch(deps, schedule, { flush: 'post' });
  watch(containerRef, (el) => {
    observer?.disconnect();
    observer = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    }
    schedule();
  }, { flush: 'post' });

  onMounted(() => {
    schedule();
    if (typeof ResizeObserver !== 'undefined' && containerRef.value && !observer) {
      observer = new ResizeObserver(measure);
      observer.observe(containerRef.value);
    }
    window.addEventListener('resize', measure);
  });

  onBeforeUnmount(() => {
    cancelAnimationFrame(raf);
    observer?.disconnect();
    window.removeEventListener('resize', measure);
  });

  return { indicatorStyle: style, indicatorReady: ready, remeasure: measure };
}
