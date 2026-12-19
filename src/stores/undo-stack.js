/**
 * 命令模式撤销/重做栈（纯 JS，无框架依赖，可在 node:test 中直接单测）。
 *
 * 每个命令形如 `{ label: string, do(): any, undo(): any }`。
 * - `execute(cmd)`：立即执行 `cmd.do()`，成功后入栈并清空重做栈。
 * - `push(cmd)`：仅把已执行的命令入栈并清空重做栈，不重复调用 `cmd.do()`。
 * - 超出 `limit` 时自动淘汰最早的历史记录。
 */

function validateCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') {
    throw new TypeError('Undo command must be an object with do() and undo() functions');
  }
  if (typeof cmd.do !== 'function' || typeof cmd.undo !== 'function') {
    throw new TypeError('Undo command must provide both do() and undo() functions');
  }
  return {
    label: String(cmd.label ?? '').trim() || '操作',
    do: cmd.do,
    undo: cmd.undo,
    at: cmd.at ?? Date.now(),
  };
}

function summarize(entry) {
  return entry ? { label: entry.label, at: entry.at } : null;
}

export function createUndoStack({ limit = 50 } = {}) {
  const maxEntries = limit === 0 ? 0 : Math.max(1, Math.floor(Number(limit) || 50));
  const undoStack = [];
  const redoStack = [];

  function appendUndo(entry) {
    redoStack.length = 0;
    if (maxEntries === 0) return;
    undoStack.push(entry);
    if (undoStack.length > maxEntries) {
      undoStack.splice(0, undoStack.length - maxEntries);
    }
  }

  return {
    /** 执行命令并压入撤销栈；若 do() 抛错则不改变历史栈。 */
    execute(cmd) {
      const entry = validateCommand(cmd);
      const result = entry.do();
      appendUndo(entry);
      return result;
    },

    /** 将外部已应用的命令直接压入撤销栈（不调用 do()），并清空重做栈。 */
    push(cmd) {
      const entry = validateCommand(cmd);
      appendUndo(entry);
      return true;
    },

    /** 撤销栈顶命令；若无可撤销命令返回 null；若 undo() 抛错则保持原栈不变。 */
    undo() {
      if (!undoStack.length) return null;
      const entry = undoStack[undoStack.length - 1];
      const result = entry.undo();
      undoStack.pop();
      redoStack.push(entry);
      return { label: entry.label, at: entry.at, result };
    },

    /** 重做栈顶命令；若无可重做命令返回 null；若 do() 抛错则保持原栈不变。 */
    redo() {
      if (!redoStack.length) return null;
      const entry = redoStack[redoStack.length - 1];
      const result = entry.do();
      redoStack.pop();
      undoStack.push(entry);
      if (maxEntries > 0 && undoStack.length > maxEntries) {
        undoStack.splice(0, undoStack.length - maxEntries);
      }
      return { label: entry.label, at: entry.at, result };
    },

    canUndo() {
      return undoStack.length > 0;
    },

    canRedo() {
      return redoStack.length > 0;
    },

    peekUndo() {
      return summarize(undoStack[undoStack.length - 1]);
    },

    peekRedo() {
      return summarize(redoStack[redoStack.length - 1]);
    },

    clear() {
      undoStack.length = 0;
      redoStack.length = 0;
    },

    /** 返回当前撤销与重做栈的只读快照（oldest -> newest）。 */
    history() {
      return {
        limit: maxEntries,
        undo: undoStack.map(summarize),
        redo: redoStack.map(summarize),
      };
    },
  };
}
