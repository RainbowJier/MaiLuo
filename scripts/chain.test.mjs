import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAllGraph, buildBizFlowGraph, buildFnGraph, chartOption, escapeHtml } from '../src/chain.js';

/** 功能名、URL、来源行号全部来自模型输出 */
const HOSTILE = {
  id: 'x', name: '<img src=x onerror=alert(1)>', method: 'get', url: '/api/<script>alert(1)</script>?a=<b>',
  desc: '', tag: ['success', 'ok'],
  front: [
    { t: 'vue', n: 'handle()', s: 'A.vue · <i>1</i>' },
    { t: 'api', n: 'api()', s: 'b.js · 2' },
    { t: 'http', n: 'GET /x', s: 'q' }
  ],
  params: { path: [{ name: '<b>id</b>' }], query: [], body: [] },
  logic: [{ t: 'check', n: '校验', where: 'A.b() · "<svg onload=alert(1)>"', branch: false, tx: null }],
  branchText: [], clsCount: 1
};
const SKELETON = /<\/?(?:b|br|span)\b[^>]*>/g;
const hasForeignMarkup = html => /<[a-z!/]/i.test(html.replace(SKELETON, ''));

test('escapeHtml escapes markup and leaves plain text alone', () => {
  assert.equal(escapeHtml('Order.vue · 12'), 'Order.vue · 12');
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  assert.equal(escapeHtml(undefined), '');
});

const checkGraph = graph => {
  const formatter = chartOption(graph.nodes, graph.links).tooltip.formatter;
  let sawEscapedName = false, sawLineBreak = false;
  for (const n of graph.nodes) {
    const html = formatter({ dataType: 'node', name: n.name, data: n });
    assert.equal(html, `<b>${escapeHtml(n.name)}</b>` + (n.tip ? `<br/><span style="color:#83827D">${n.tip}</span>` : ''));
    assert.ok(!hasForeignMarkup(n.tip || ''), `unescaped markup in tooltip: ${n.tip}`);
    if (/[<>]/.test(n.name)) sawEscapedName = true;
    if (n.tip.includes('<br>')) sawLineBreak = true;
  }
  const edge = formatter({ dataType: 'edge', data: { source: '<x>', target: '<y>', value: '<z>' } });
  assert.equal(edge, '&lt;x&gt; → &lt;y&gt;<br/><b>&lt;z&gt;</b>');
  return { sawEscapedName, sawLineBreak };
};

test('overview graph tooltips never contain model-provided markup', () => {
  const graph = buildAllGraph([HOSTILE], 900);
  assert.ok(graph.nodes.length >= 3);
  const { sawEscapedName, sawLineBreak } = checkGraph(graph);
  assert.ok(sawEscapedName);
  assert.ok(sawLineBreak);
  assert.ok(graph.nodes.some(n => (n.tip || '').includes('&lt;script&gt;alert(1)&lt;/script&gt;')));
  assert.ok(graph.nodes.some(n => (n.tip || '').includes('&lt;svg onload=alert(1)&gt;')));
});

test('single-function graph tooltips never contain model-provided markup', () => {
  const graph = buildFnGraph(HOSTILE);
  checkGraph(graph);
  assert.ok(graph.nodes.some(n => (n.tip || '').includes('A.vue · &lt;i&gt;1&lt;/i&gt;')));
});

test('graph builders still lay out nodes and links for normal data', () => {
  const fn = { ...HOSTILE, id: 'list', name: '查询', url: '/api/list', method: 'get',
    front: HOSTILE.front.map(s => ({ ...s, s: 'A.vue · 1' })), params: { path: [], query: [], body: [] },
    logic: [{ t: 'check', n: '校验权限', where: 'A.b() · 5', branch: true, tx: null }] };
  const all = buildAllGraph([fn, { ...fn, id: 'add', name: '新增', method: 'post', url: '/api/add', logic: [] }], 900);
  assert.equal(all.nodes.length, 1 + 2 + 1);
  assert.equal(all.links.length, 2 + 1);
  const single = buildFnGraph(fn);
  assert.equal(single.nodes.length, 3 + 1 + 1);
  assert.ok(single.nodes.some(n => n.name === '✗ 校验权限失败'));
});

test('buildBizFlowGraph computes layered coordinates, handles loops, and escapes tooltips', () => {
  const graph = buildBizFlowGraph({
    title: '需求流',
    nodes: [
      { id: 'n1', label: '需求讨论', type: 'start', actor: '<script>Actor</script>', desc: '<b>规则</b>' },
      { id: 'n2', label: '业务流程', type: 'step', actor: '系统', desc: '梳理流程' },
      { id: 'n3', label: '接口设计', type: 'decision', actor: '架构', desc: '确认接口' },
      { id: 'n4', label: '功能实现', type: 'end', actor: '子代理', desc: '并行落地' }
    ],
    edges: [
      { from: 'n1', to: 'n2', label: '确认', kind: 'normal' },
      { from: 'n2', to: 'n1', label: '讨论', kind: 'loop' },
      { from: 'n2', to: 'n3', label: '通过', kind: 'branch' },
      { from: 'n3', to: 'n4', label: '拆分', kind: 'normal' }
    ]
  }, 900);
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.links.length, 4);
  const xs = graph.nodes.map(n => n.x);
  assert.ok(xs[0] < xs[1] && xs[1] < xs[2] && xs[2] < xs[3], 'layered x coordinates must increase along forward edges');
  assert.ok(graph.nodes[0].tip.includes('&lt;script&gt;Actor&lt;/script&gt;'));
  assert.ok(!hasForeignMarkup(graph.nodes[0].tip.replace(/<br\/>/g, '')));
});
