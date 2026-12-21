// Parse a single-file Git patch. Pair adjacent removals/additions only within
// one change block, preserving separate line numbers across context gaps.
export function parseTaskDiff(patch) {
  const inline = [], split = [];
  let left, right, added = 0, removed = 0;
  let minus = [], plus = [];
  function flush() {
    for (let i = 0; i < Math.max(minus.length, plus.length); i++) {
      split.push({ left: minus[i], right: plus[i] });
    }
    minus = [];
    plus = [];
  }
  for (const line of patch.split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      flush();
      left = Number(header[1]);
      right = Number(header[2]);
      const row = { header: line };
      inline.push(row);
      split.push(row);
    } else if (left !== undefined && line) {
      if (line.startsWith('\\')) {
        const last = inline.at(-1);
        if (last && !last.header) last.noNewline = true;
        continue;
      }
      const text = line.slice(1);
      if (line[0] === '-') {
        const row = { text, old: left++, sign: '-' };
        minus.push(row);
        inline.push(row);
        removed++;
      } else if (line[0] === '+') {
        const row = { text, next: right++, sign: '+' };
        plus.push(row);
        inline.push(row);
        added++;
      } else if (line[0] === ' ') {
        flush();
        const row = { text, old: left++, next: right++, sign: ' ' };
        inline.push(row);
        split.push({ left: row, right: row });
      }
    }
  }
  flush();
  return { inline, split, added, removed };
}
