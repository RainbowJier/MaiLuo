<script>
/**
 * 一句话的片段渲染：文字、已确认的值、待确认的方框。
 * 用渲染函数而不是模板，是因为片段之间不能被模板空白插进空格——中文句子里「展开到 第 1 层 。」是错的，
 * 要不要补空格由 joinsWithSpace 按中英文习惯决定。
 */
import { h } from 'vue';
import { isOpen, joinsWithSpace, slotText } from '../draft.js';

/** 把一句话拆成片段；frozen 时方框只是静态的（改写对照里用），否则是能点开的按钮。 */
function toPieces(parts, frozen) {
  const out = [];
  for (const part of parts || []) {
    let piece;
    if (part.text != null) piece = { kind: 'text', text: part.text };
    else if (isOpen(part.slot)) piece = { kind: 'slot', text: slotText(part.slot) || '待确认', slot: part.slot };
    else piece = { kind: 'set', text: part.slot.answer };
    if (frozen && piece.kind === 'slot') piece = { kind: 'set', text: piece.text, frozen: true };
    const prev = out.at(-1);
    if (prev && joinsWithSpace(prev.text, piece.text)) piece.gap = true;
    out.push(piece);
  }
  return out;
}

export default {
  name: 'DraftParts',
  props: {
    parts: { type: Array, required: true },
    frozen: { type: Boolean, default: false },
    openIndex: { type: Number, default: null },     // 打开着浮层的槽位下标
    justSetIndex: { type: Number, default: null },  // 刚确认的槽位，闪一下
  },
  emits: ['slot'],
  computed: {
    pieces() { return toPieces(this.parts, this.frozen); },
  },
  render() {
    const { openIndex, justSetIndex } = this;
    return h('span', { class: 'dr-parts' }, this.pieces.map((piece, index) => {
      const nodes = [];
      if (piece.gap) nodes.push(h('span', { class: 'dr-gap' }, ' '));
      if (piece.kind === 'text') {
        nodes.push(piece.text);
      } else if (piece.kind === 'set') {
        nodes.push(h('span', { class: ['dr-set', { 'dr-frozen': piece.frozen, 'dr-justset': justSetIndex === index }], 'data-index': index }, piece.text));
      } else {
        nodes.push(h('button', {
          type: 'button', class: ['dr-slot', { open: openIndex === index }], 'data-slot': '', 'data-index': index,
          'aria-haspopup': 'dialog', 'aria-expanded': openIndex === index ? 'true' : 'false',
          title: `${piece.slot.question}（还没确认，点开选择）`,
          onClick: () => this.$emit('slot', index),
        }, [
          h('span', piece.text),
          h('svg', { class: 'dr-slot-ic', viewBox: '0 0 16 16', width: 11, height: 11, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'aria-hidden': 'true' }, [
            h('circle', { cx: 8, cy: 8, r: 5.5 }),
            h('path', { d: 'M8 5v3.2l2 1.4' }),
          ]),
        ]));
      }
      return nodes;
    }));
  },
};
</script>
