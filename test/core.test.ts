import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { demoGraph, demoMethods } from '../src/core/sample';
import { generatePython } from '../src/core/generate';
import { hydrateGraph } from '../src/core/enrich';
import {
  connect, connectionError, createMethodNode, createValueNode, findFreeSpot, graphBounds, nodeHeight, NODE_WIDTH, portPosition, removeNodes,
  setDetailLevel, valuesVisible,
} from '../src/core/graph';
import { layoutGraph } from '../src/core/layout';
import { appendModule, collapseGraph, pruneSegments, replaceBlockMembers } from '../src/core/merge';
import { describeSegment } from '../src/core/describe';
import type { FlowGraph, MethodSpec, ParseResult } from '../src/core/types';

const root = process.cwd();

describe('code generation', () => {
  it('round-trips the demo flow into readable Python', () => {
    const graph = demoGraph();
    const result = generatePython(graph);
    expect(result.ok).toBe(true);
    expect(result.code).toContain('def main(x: float, y: float) -> float:');
    expect(result.code).toContain('s = add(x, y)');
    expect(result.code).toContain('n = normalize(s, 2.0)');
    expect(result.code).toContain('return n');
  });

  it('renders operators as infix expressions and keeps output names', () => {
    const graph: FlowGraph = {
      version: 1,
      id: 'g',
      name: 'sum',
      language: 'python',
      entryKind: 'function',
      params: [
        { name: 'a', type: 'number' },
        { name: 'b', type: 'number' },
      ],
      returns: [{ name: 'c', type: 'number' }],
      nodes: [],
      values: [],
      edges: [],
      warnings: [],
    };
    const a = createValueNode({ kind: 'input', name: 'a', type: 'number', position: { x: 0, y: 0 } });
    const b = createValueNode({ kind: 'input', name: 'b', type: 'number', position: { x: 0, y: 80 } });
    const node = createMethodNode({ ...demoMethods()[0], id: 'op.add', name: 'add', kind: 'operator', op: '+', origin: 'builtin', category: '运算符' }, { x: 300, y: 0 });
    const c = createValueNode({ kind: 'output', name: 'c', type: 'number', position: { x: 620, y: 0 } });
    graph.values.push(a, b, c);
    graph.nodes.push(node);
    connect(graph, { node: a.id, port: `${a.id}:out` }, { node: node.id, port: node.inputs[0].id });
    connect(graph, { node: b.id, port: `${b.id}:out` }, { node: node.id, port: node.inputs[1].id });
    connect(graph, { node: node.id, port: node.outputs[0].id }, { node: c.id, port: `${c.id}:in` });
    layoutGraph(graph);
    const result = generatePython(graph);
    expect(result.ok).toBe(true);
    expect(result.code).toContain('c = (a + b)');
    expect(result.code).toContain('return c');
  });

  it('rejects a connection that would create a cycle', () => {
    const graph = demoGraph();
    const a = graph.nodes[0];
    const b = graph.nodes[1];
    const result = connectionError(graph, { node: b.id, port: b.outputs[0].id }, { node: a.id, port: a.inputs[0].id });
    expect(result).toContain('环');
  });

  it('generates valid syntax for conditional expressions and subscripts', () => {
    const source = [
      'def pick(a, b, flag):',
      '    x = a if flag else b',
      '    return x[0]',
    ].join('\n');
    const payload = JSON.stringify({ source, filename: 'pick.py', entry: 'pick' });
    const output = execFileSync('python', [path.join(root, 'python/parse_flow.py')], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    const parsed = JSON.parse(output) as ParseResult;
    const result = generatePython(hydrateGraph(parsed.graph, parsed.methods));
    expect(result.ok).toBe(true);
    expect(result.code).toContain('if');
    expect(result.code).toContain('[0]');
  });

  it('refuses to generate an empty module', () => {
    const graph: FlowGraph = {
      version: 1,
      id: 'empty',
      name: 'empty',
      language: 'python',
      entryKind: 'module',
      params: [],
      returns: [],
      nodes: [],
      values: [],
      edges: [],
      warnings: [],
    };
    const result = generatePython(graph);
    expect(result.ok).toBe(false);
  });
});

describe('layout and placement', () => {
  it('folds non-inherited values into method interface defaults', () => {
    const graph = demoGraph();
    const add = graph.nodes.find((node) => node.name === 'add')!;
    const normalize = graph.nodes.find((node) => node.name === 'normalize')!;
    expect(add.inputs.map((port) => port.defaultValue)).toEqual(['x', 'y']);
    expect(normalize.inputs[1].defaultValue).toBe('2.0');
    expect(graph.values.filter((value) => value.kind === 'input').every((value) => value.hidden)).toBe(true);
    expect(graph.values.some((value) => value.kind === 'literal')).toBe(false);
    expect(graph.params.map((param) => param.name)).toEqual(['x', 'y']);
  });

  it('aligns front-parallel children and end-parallel parents', () => {
    const spec = (name: string): MethodSpec => ({
      id: name,
      name,
      kind: 'function',
      category: 'test',
      signature: `${name}()`,
      effect: name,
      params: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }],
      returns: [{ name: 'c', type: 'number' }],
      origin: 'user',
    });
    const graph: FlowGraph = {
      version: 1,
      id: 'parallel',
      name: 'main',
      language: 'python',
      entryKind: 'module',
      params: [],
      returns: [],
      nodes: [],
      values: [],
      edges: [],
      warnings: [],
    };
    const add = (id: string) => {
      const node = createMethodNode(spec(id), { x: 0, y: 0 }, id);
      graph.nodes.push(node);
      return node;
    };
    const a = add('a');
    const f = add('f');
    const e = add('e');
    const b = add('b');
    const c = add('c');
    const d = add('d');
    const edge = (id: string, fromId: string, to: typeof a, toIndex: number) => ({
      id,
      from: { node: fromId, port: `${fromId}:out:0` },
      to: { node: to.id, port: to.inputs[toIndex].id },
    });
    // front: a -> b, c; f -> e -> b (b deeper than c)
    graph.edges.push(
      edge('e1', f.id, e, 0),
      edge('e2', e.id, b, 0),
      edge('e3', a.id, b, 1),
      edge('e4', a.id, c, 0),
      // end: b and c both feed d
      edge('e5', b.id, d, 0),
      edge('e6', c.id, d, 1),
    );
    layoutGraph(graph, { orientation: 'horizontal', width: 1200, height: 800 });
    expect(b.position.x).toBe(c.position.x);
    expect(d.position.x).toBeGreaterThan(b.position.x);
  });

  it('converges when a child consumes an ancestor and its descendant', () => {
    const spec = (name: string): MethodSpec => ({
      id: name,
      name,
      kind: 'function',
      category: 'test',
      signature: `${name}(a, b)`,
      effect: name,
      params: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }],
      returns: [{ name: 'c', type: 'number' }],
      origin: 'user',
    });
    const a = createMethodNode(spec('a'), { x: 0, y: 0 }, 'a');
    const b = createMethodNode(spec('b'), { x: 0, y: 0 }, 'b');
    const c = createMethodNode(spec('c'), { x: 0, y: 0 }, 'c');
    const edge = (id: string, from: typeof a, to: typeof a, toIndex: number) => ({
      id,
      from: { node: from.id, port: from.outputs[0].id },
      to: { node: to.id, port: to.inputs[toIndex].id },
    });
    const graph: FlowGraph = {
      version: 1,
      id: 'ancestor-sibling',
      name: 'main',
      language: 'python',
      entryKind: 'module',
      params: [],
      returns: [],
      nodes: [a, b, c],
      values: [],
      // a -> b, and both a and b feed c: forcing a and b onto one layer
      // would demand a.up = b.up + 1 at the same time (layout must converge)
      edges: [
        edge('e1', a, b, 0),
        edge('e2', a, c, 0),
        edge('e3', b, c, 1),
      ],
      warnings: [],
    };
    layoutGraph(graph, { orientation: 'vertical', width: 900, height: 1200 });
    expect(a.position.y).toBeLessThan(b.position.y);
    expect(b.position.y).toBeLessThan(c.position.y);
  });

  it('lays unrelated independent methods in the same layer', () => {
    const spec = (name: string): MethodSpec => ({
      id: name,
      name,
      kind: 'function',
      category: 'test',
      signature: `${name}()`,
      effect: name,
      params: [],
      returns: [{ name: 'result', type: 'number' }],
      origin: 'user',
    });
    const a = createMethodNode(spec('a'), { x: 0, y: 0 }, 'a');
    const b = createMethodNode(spec('b'), { x: 0, y: 0 }, 'b');
    const graph: FlowGraph = {
      version: 1,
      id: 'unrelated',
      name: 'main',
      language: 'python',
      entryKind: 'module',
      params: [],
      returns: [],
      nodes: [a, b],
      values: [],
      edges: [],
      warnings: [],
    };
    layoutGraph(graph, { orientation: 'horizontal', width: 1200, height: 800 });
    expect(a.position.x).toBe(b.position.x);
  });

  it('puts vertical inputs on top and outputs on bottom', () => {
    const graph = demoGraph();
    layoutGraph(graph, { orientation: 'vertical', width: 900, height: 1200 });
    const add = graph.nodes.find((node) => node.name === 'add')!;
    const normalize = graph.nodes.find((node) => node.name === 'normalize')!;
    expect(add.position.y).toBeLessThan(normalize.position.y);
    const input = portPosition(graph, { node: add.id, port: add.inputs[0].id }, 'vertical');
    const output = portPosition(graph, { node: add.id, port: add.outputs[0].id }, 'vertical');
    expect(input.y).toBeCloseTo(add.position.y);
    expect(output.y).toBeCloseTo(add.position.y + nodeHeight(add));
    expect(input.x).toBeGreaterThan(add.position.x);
    expect(input.x).toBeLessThan(add.position.x + NODE_WIDTH());
  });

  it('keeps parallel methods on the same row in vertical mode', () => {
    const spec = (name: string): MethodSpec => ({
      id: name,
      name,
      kind: 'function',
      category: 'test',
      signature: `${name}(a, b)`,
      effect: name,
      params: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }],
      returns: [{ name: 'c', type: 'number' }],
      origin: 'user',
    });
    const add = createMethodNode(spec('add'), { x: 0, y: 0 }, 'add');
    const menos = createMethodNode(spec('menos'), { x: 0, y: 0 }, 'menos');
    const xiangjia = createMethodNode(spec('xiangjia'), { x: 0, y: 0 }, 'xiangjia');
    const edge = (id: string, from: typeof add, to: typeof add, toIndex: number) => ({
      id,
      from: { node: from.id, port: from.outputs[0].id },
      to: { node: to.id, port: to.inputs[toIndex].id },
    });
    const graph: FlowGraph = {
      version: 1,
      id: 'vertical-parallel',
      name: 'main',
      language: 'python',
      entryKind: 'module',
      params: [],
      returns: [],
      nodes: [add, menos, xiangjia],
      values: [],
      edges: [
        edge('e1', add, xiangjia, 0),
        edge('e2', menos, xiangjia, 1),
      ],
      warnings: [],
    };
    layoutGraph(graph, { orientation: 'vertical', width: 1000, height: 1200 });
    expect(add.position.y).toBe(menos.position.y);
    expect(add.position.x).not.toBe(menos.position.x);
    expect(xiangjia.position.y).toBeGreaterThan(add.position.y);
  });

  it('keeps a wide parallel layer on one row and lets fit handle the width', () => {
    const spec = (name: string): MethodSpec => ({
      id: name,
      name,
      kind: 'function',
      category: 'test',
      signature: `${name}(a, b)`,
      effect: name,
      params: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }],
      returns: [{ name: 'c', type: 'number' }],
      origin: 'user',
    });
    // six parallel producers feed one consumer: one row ~1900px wide
    const producers = Array.from({ length: 6 }, (_, i) =>
      createMethodNode(spec(`p${i}`), { x: 0, y: 0 }, `p${i}`));
    const sink = createMethodNode(
      { ...spec('sink'), params: Array.from({ length: 6 }, (_, i) => ({ name: `a${i}`, type: 'number' })) },
      { x: 0, y: 0 },
      'sink',
    );
    const edges = producers.map((producer, i) => ({
      id: `e${i}`,
      from: { node: producer.id, port: producer.outputs[0].id },
      to: { node: sink.id, port: sink.inputs[i].id },
    }));
    const graph: FlowGraph = {
      version: 1,
      id: 'vertical-parallel-row',
      name: 'main',
      language: 'python',
      entryKind: 'module',
      params: [],
      returns: [],
      nodes: [...producers, sink],
      values: [],
      edges,
      warnings: [],
    };
    const width = 900;
    layoutGraph(graph, { orientation: 'vertical', width, height: 1400 });
    // one layer = one row: all producers share the same y and never overlap
    const ys = new Set(producers.map((node) => Math.round(node.position.y)));
    expect(ys.size).toBe(1);
    const xs = producers.map((node) => node.position.x).sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i += 1) {
      expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(NODE_WIDTH());
    }
    // the consumer sits on the row below
    expect(sink.position.y).toBeGreaterThan(producers[0].position.y);
    // the wide row may overflow the window; fit (zoom floor 0.05) is what
    // brings it into view
    expect(Math.max(...xs)).toBeGreaterThan(width - 200);
  });

  it('adapts geometry per detail level while gaps stay fixed', () => {
    setDetailLevel('compact');
    try {
      const spec = (name: string): MethodSpec => ({
        id: name,
        name,
        kind: 'function',
        category: 'test',
        signature: `${name}(a, b)`,
        effect: name,
        params: [{ name: 'a', type: 'number' }, { name: 'b', type: 'number' }],
        returns: [{ name: 'c', type: 'number' }],
        origin: 'user',
      });
      const a = createMethodNode(spec('a'), { x: 0, y: 0 }, 'a');
      const b = createMethodNode(spec('b'), { x: 0, y: 0 }, 'b');
      const pill = createValueNode({ kind: 'literal', name: 'x', type: 'number', position: { x: 0, y: 0 } });
      const graph: FlowGraph = {
        version: 1,
        id: 'detail-level',
        name: 'main',
        language: 'python',
        entryKind: 'module',
        params: [],
        returns: [],
        nodes: [a, b],
        values: [pill],
        edges: [],
        warnings: [],
      };
      layoutGraph(graph, { orientation: 'vertical', width: 1000, height: 1400 });
      expect(NODE_WIDTH()).toBeCloseTo(210);
      // 参数行不再占高：头部（随标题折行）+ 底部留白
      expect(nodeHeight(a)).toBeCloseTo(Math.round(20 * 1.7 + 17 * 1.7) + 10);
      // 行距保持固定（44），不随层级缩放
      expect(b.position.x - a.position.x).toBeCloseTo(NODE_WIDTH() + 44);
      // 隐藏的变量胶囊不占边界
      expect(graphBounds(graph).width).toBeCloseTo(2 * NODE_WIDTH() + 44);
      expect(valuesVisible()).toBe(false);
    } finally {
      setDetailLevel('full');
    }
  });

  it('grows the node head so the full description always shows', () => {
    const spec = (name: string, effect: string): MethodSpec => ({
      id: name,
      name,
      kind: 'function',
      category: 'test',
      signature: `${name}(a)`,
      effect,
      params: [{ name: 'a', type: 'number' }],
      returns: [{ name: 'c', type: 'number' }],
      origin: 'user',
    });
    const short = createMethodNode(spec('short', 'a'), { x: 0, y: 0 }, 'short');
    const long = createMethodNode(
      spec('long', '把每个字段转换为合适的类型并做缺失值填充与归一化处理后再写入数据库表并按日期排序输出最终结果'),
      { x: 0, y: 0 },
      'long',
    );
    const graph: FlowGraph = {
      version: 1,
      id: 'head-grows',
      name: 'main',
      language: 'python',
      entryKind: 'module',
      params: [],
      returns: [],
      nodes: [short, long],
      values: [],
      edges: [],
      warnings: [],
    };
    layoutGraph(graph, { orientation: 'vertical', width: 1000, height: 1400 });
    // 长简介的节点更高（头部多行）；同行内矮节点垂直居中，不超出行底
    expect(nodeHeight(long)).toBeGreaterThan(nodeHeight(short) + 16);
    expect(short.position.y + nodeHeight(short)).toBeLessThanOrEqual(long.position.y + nodeHeight(long));
  });

  it('keeps orphan values clear of nodes across vertical reflows', () => {
    const join = createMethodNode({
      id: 'join', name: 'join', kind: 'function', category: 'test',
      signature: 'join(a, b)', effect: 'join', params: [{ name: 'a', type: 'number' }],
      returns: [{ name: 'c', type: 'number' }], origin: 'user',
    }, { x: 0, y: 0 }, 'join');
    const lit = createValueNode({ kind: 'literal', name: "['time', 'price']", type: 'any', position: { x: 0, y: 0 } });
    const comp = createValueNode({ kind: 'literal', name: '[f(t) for t in xs]', type: 'any', position: { x: 0, y: 0 } });
    const graph: FlowGraph = {
      version: 1, id: 'orphan-v', name: 'main', language: 'python',
      entryKind: 'function', params: [], returns: [],
      nodes: [join], values: [lit, comp], edges: [], warnings: [],
    };
    // reflow at two window sizes; orphans must never drift onto the node
    for (const [width, height] of [[900, 1200], [620, 1100]] as const) {
      layoutGraph(graph, { orientation: 'vertical', width, height });
      for (const value of [lit, comp]) {
        for (const node of graph.nodes) {
          const overlapX = Math.min(value.position.x + 120, node.position.x + NODE_WIDTH()) - Math.max(value.position.x, node.position.x);
          const overlapY = Math.min(value.position.y + 46, node.position.y + nodeHeight(node)) - Math.max(value.position.y, node.position.y);
          expect(overlapX <= 4 || overlapY <= 4).toBe(true);
        }
      }
    }
    // orphans get spread instead of stacking on one spot
    expect(lit.position.x).not.toBe(comp.position.x);
  });

  it('places a new block without overlapping existing blocks', () => {
    const graph = demoGraph();
    const candidate = { x: graph.nodes[0].position.x, y: graph.nodes[0].position.y };
    const spot = findFreeSpot(graph, candidate, 230, 120);
    const bounds = graphBounds(graph);
    const overlaps = graph.nodes.some((n) => {
      return !(
        spot.x + 230 + 10 <= n.position.x ||
        n.position.x + 230 + 10 <= spot.x ||
        spot.y + 120 + 10 <= n.position.y ||
        n.position.y + nodeHeight(n) + 10 <= spot.y
      );
    });
    expect(overlaps).toBe(false);
    expect(bounds.width).toBeGreaterThan(0);
  });

  it('layers independent producers together and their consumer one step later', () => {
    const spec = (name: string): MethodSpec => ({
      id: name,
      name,
      kind: 'function',
      category: 'test',
      signature: `${name}(a, b)`,
      effect: name,
      params: [
        { name: 'a', type: 'number' },
        { name: 'b', type: 'number' },
      ],
      returns: [{ name: 'c', type: 'number' }],
      origin: 'user',
    });
    const add = createMethodNode(spec('add'), { x: 0, y: 0 }, 'add');
    const menos = createMethodNode(spec('menos'), { x: 0, y: 0 }, 'menos');
    const xiangjia = createMethodNode(spec('xiangjia'), { x: 0, y: 0 }, 'xiangjia');
    const value = (id: string, name: string, kind: 'input' | 'output') =>
      createValueNode({ id, kind, name, type: 'number', position: { x: 0, y: 0 } });
    const x = value('x', 'x', 'input');
    const y = value('y', 'y', 'input');
    const a = value('a', 'a', 'output');
    const b = value('b', 'b', 'output');
    const c = value('c', 'c', 'output');
    const edge = (id: string, from: { node: string; port: string }, to: { node: string; port: string }) => ({ id, from, to });
    const graph: FlowGraph = {
      version: 1,
      id: 'layers',
      name: 'main',
      language: 'python',
      entryKind: 'function',
      params: [],
      returns: [],
      nodes: [add, menos, xiangjia],
      values: [x, y, a, b, c],
      edges: [
        edge('e1', { node: x.id, port: `${x.id}:out` }, { node: add.id, port: add.inputs[0].id }),
        edge('e2', { node: y.id, port: `${y.id}:out` }, { node: add.id, port: add.inputs[1].id }),
        edge('e3', { node: x.id, port: `${x.id}:out` }, { node: menos.id, port: menos.inputs[0].id }),
        edge('e4', { node: y.id, port: `${y.id}:out` }, { node: menos.id, port: menos.inputs[1].id }),
        edge('e5', { node: add.id, port: add.outputs[0].id }, { node: a.id, port: `${a.id}:in` }),
        edge('e6', { node: menos.id, port: menos.outputs[0].id }, { node: b.id, port: `${b.id}:in` }),
        edge('e7', { node: a.id, port: `${a.id}:out` }, { node: xiangjia.id, port: xiangjia.inputs[0].id }),
        edge('e8', { node: b.id, port: `${b.id}:out` }, { node: xiangjia.id, port: xiangjia.inputs[1].id }),
        edge('e9', { node: xiangjia.id, port: xiangjia.outputs[0].id }, { node: c.id, port: `${c.id}:in` }),
      ],
      warnings: [],
    };

    layoutGraph(graph, { orientation: 'horizontal', width: 1400, height: 900 });
    expect(add.position.x).toBe(menos.position.x);
    expect(xiangjia.position.x).toBeGreaterThan(add.position.x);
    expect(a.position.x).toBeGreaterThan(add.position.x + NODE_WIDTH());
    expect(b.position.x).toBeGreaterThan(menos.position.x + NODE_WIDTH());
    expect(c.position.x).toBeGreaterThan(xiangjia.position.x + NODE_WIDTH());
  });
});

describe('python bridge', () => {
  it('parses the sample file into the expected data-flow chain', () => {
    const source = [
      'def add(a: float, b: float) -> float:',
      '    """加和 a、b 为 c"""',
      '    c = a + b',
      '    return c',
      '',
      'def normalize(x: float, scale: float) -> float:',
      '    """按 scale 缩放 x"""',
      '    return x / scale',
      '',
      'def main(x: float, y: float) -> float:',
      '    s = add(x, y)',
      '    n = normalize(s, 2.0)',
      '    return n',
    ].join('\n');
    const payload = JSON.stringify({ source, filename: 'sample.py', entry: 'main' });
    const output = execFileSync('python', [path.join(root, 'python/parse_flow.py')], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    const parsed = JSON.parse(output) as ParseResult;
    expect(parsed.ok).toBe(true);
    expect(parsed.graph.nodes).toHaveLength(2);
    expect(parsed.graph.values.filter((v) => v.kind === 'input').map((v) => v.name)).toEqual(['x', 'y']);
    expect(parsed.graph.values.filter((v) => v.kind === 'output').map((v) => v.name)).toEqual(['n']);
    const graph = hydrateGraph(parsed.graph, parsed.methods);
    const add = graph.nodes.find((node) => node.name === 'add')!;
    const normalize = graph.nodes.find((node) => node.name === 'normalize')!;
    expect(add.inputs.map((port) => port.defaultValue)).toEqual(['x', 'y']);
    expect(normalize.inputs[1].defaultValue).toBe('2.0');
    expect(graph.values.filter((value) => value.kind === 'input').every((value) => value.hidden)).toBe(true);
    const result = generatePython(graph);
    expect(result.ok).toBe(true);
    expect(result.code).toContain('s = add(x, y)');
    expect(result.code).toContain('n = normalize(s, 2.0)');
    expect(result.code).toContain('return n');
  });

  it('parses notebook cells as a combined graph and as a single cell', () => {
    const cells = [
      { source: 'def scale(x, k=2):\n    return x * k\n' },
      { source: '%matplotlib inline\ny = scale(3)\nprint(y)\n' },
    ];
    const run = (cellIndex: number) => {
      const payload = JSON.stringify({ filename: 'demo.ipynb', cells, cellIndex });
      const output = execFileSync('python', [path.join(root, 'python/parse_flow.py')], {
        input: payload,
        encoding: 'utf8',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
      return JSON.parse(output) as ParseResult;
    };
    const all = run(-1);
    expect(all.ok).toBe(true);
    expect(all.graph.cells).toHaveLength(2);
    expect(all.graph.nodes.map((node) => node.cellIndex)).toContain(1);
    expect(all.methods.map((method) => method.name)).toContain('scale');
    const cell = run(1);
    expect(cell.ok).toBe(true);
    expect(cell.graph.name).toBe('Cell 2');
    expect(cell.graph.cellIndex).toBe(1);
    expect(cell.graph.nodes.every((node) => node.cellIndex === 1)).toBe(true);
  });
});

describe('block regions', () => {
  const parse = (source: string, entry: string): ParseResult => {
    const payload = JSON.stringify({ source, filename: 'blocks.py', entry });
    const output = execFileSync('python', [path.join(root, 'python/parse_flow.py')], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    return JSON.parse(output) as ParseResult;
  };

  const dispatch = [
    'def dispatch(expr):',
    '    if expr is None:',
    '        return []',
    '    if isinstance(expr, int):',
    '        out = str(expr)',
    '    elif isinstance(expr, str):',
    '        out = expr.strip()',
    '    elif isinstance(expr, (list, tuple)):',
    '        out = len(expr)',
    '    else:',
    '        out = repr(expr)',
    '    return out',
  ].join('\n');

  it('partitions every node into exactly one block', () => {
    const parsed = parse(dispatch, 'dispatch');
    expect(parsed.ok).toBe(true);
    const regions = parsed.graph.regions ?? [];
    expect(regions.length).toBeGreaterThan(1);
    const seen = new Set<string>();
    for (const region of regions) {
      for (const id of region.nodes) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
    }
    expect(seen.size).toBe(parsed.graph.nodes.length);
  });

  it('turns an if/elif chain into one named block per branch', () => {
    const parsed = parse(dispatch, 'dispatch');
    const labels = (parsed.graph.regions ?? []).map((region) => region.label);
    // isinstance(...) guards collapse to "<subject> 是 <Type>"
    expect(labels).toContain('expr 是 int');
    expect(labels).toContain('expr 是 str');
    expect(labels).toContain('expr 是 list/tuple');
    expect(labels).toContain('否则');
  });

  it('keeps small functions intact instead of merging them into one lump', () => {
    const source = [
      'def small(a, b):',
      '    if a > b:',
      '        return a - b',
      '    return a + b',
    ].join('\n');
    const parsed = parse(source, 'small');
    const regions = parsed.graph.regions ?? [];
    expect(regions).toHaveLength(2);
    expect(regions[0].kind).toBe('case');
    expect(regions[1].kind).toBe('linear');
  });

  it('never emits a zero-size block for a docstring', () => {
    const source = [
      'def load(path):',
      '    """读表：附件1 代表日 电价/负载/光伏。"""',
      '    df = read_excel(path)',
      '    return df',
    ].join('\n');
    const parsed = parse(source, 'load');
    expect(parsed.ok).toBe(true);
    const regions = parsed.graph.regions ?? [];
    expect(regions.length).toBeGreaterThan(0);
    // docstring 不产出图节点，若块视图不对齐 body 就会留下 "0 段" 空块
    expect(regions.filter((region) => region.size === 0)).toEqual([]);
    expect(regions[0].startLine).toBeGreaterThan(1);
  });

  it('survives hydrate and does not perturb code generation', () => {
    const parsed = parse(dispatch, 'dispatch');
    const before = generatePython(hydrateGraph(parsed.graph, parsed.methods));
    const graph = hydrateGraph(parsed.graph, parsed.methods);
    expect(graph.regions).toHaveLength(parsed.graph.regions!.length);
    const after = generatePython(graph);
    expect(after.code).toBe(before.code);
  });
});

describe('merged blocks', () => {
  const parse = (source: string, entry: string): ParseResult => {
    const payload = JSON.stringify({ source, filename: 'merge.py', entry });
    const output = execFileSync('python', [path.join(root, 'python/parse_flow.py')], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    return JSON.parse(output) as ParseResult;
  };

  const source = [
    'def load(path):',
    '    df = pd.read_excel(path)',
    '    df = df.set_index("t").reindex(TIME_LABELS)',
    '    return df.astype(float)',
  ].join('\n');

  it('folds the chain into semantic segments', () => {
    const parsed = parse(source, 'load');
    expect(parsed.ok).toBe(true);
    const segments = parsed.graph.segments ?? [];
    expect(segments.length).toBeGreaterThanOrEqual(3);
    const kinds = segments.map((segment) => segment.kind);
    expect(kinds).toContain('read');
    expect(kinds).toContain('index');
    expect(kinds).toContain('morph');
    // 索引整理合并成一块，而不是每个算子一块
    const index = segments.find((segment) => segment.kind === 'index')!;
    expect(index.size).toBe(2);
    // 读取块命名为「读取并初始化」，格式转换要明确从什么转为什么
    const read = segments.find((segment) => segment.kind === 'read')!;
    expect(read.label).toBe('读取并初始化');
    const morph = segments.find((segment) => segment.kind === 'morph')!;
    expect(morph.label).toBe('格式转换：df → float');
  });

  it('prunes deleted members and refreshes block ports', () => {
    const parsed = parse(source, 'load');
    const graph = parsed.graph;
    const before = (graph.segments ?? []).length;
    const memberId = graph.segments![0].members[0];
    removeNodes(graph, [memberId]);
    pruneSegments(graph, new Set([memberId]));
    for (const segment of graph.segments ?? []) {
      expect(segment.members.length).toBeGreaterThan(0);
      for (const id of segment.members) {
        expect(graph.nodes.some((node) => node.id === id)).toBe(true);
      }
    }
    expect((graph.segments ?? []).length).toBeLessThanOrEqual(before);
  });

  it('replaces a block with a spliced graph and rewires boundaries by name', () => {
    const flowSource = [
      'def flow(df):',
      '    a = df.sum()',
      '    b = a / 2',
      '    return b',
    ].join('\n');
    const parsed = parse(flowSource, 'flow');
    const graph = parsed.graph;
    const segment = graph.segments![0];
    const memberIds = new Set(segment.members);
    const dfValue = graph.values.find((value) => value.name === 'df')!;
    const bValue = graph.values.find((value) => value.kind === 'output' || value.name === 'b')!;
    expect(memberIds.size).toBeGreaterThan(0);

    // the "AI adjustment" result: same computation, different implementation
    const adjusted = parse([
      'def block(df):',
      '    a = df.sum()',
      '    b = a * 0.5',
      '    return b',
    ].join('\n'), 'block');
    replaceBlockMembers(graph, segment, adjusted.graph);

    // old members are gone; the replacement nodes carry the segment
    for (const id of memberIds) {
      expect(graph.nodes.some((node) => node.id === id)).toBe(false);
    }
    expect(graph.nodes.length).toBe(2);
    expect(segment.members.length).toBe(2);
    expect(graph.nodes.some((node) => node.name === 'mul')).toBe(true);

    // boundaries rewired by name: df feeds the new sum, the new mul feeds b
    const dfToSum = graph.edges.some((edge) =>
      edge.from.node === dfValue.id && graph.nodes.some((node) =>
        node.id === edge.to.node && node.name === 'sum'));
    const mulToB = graph.edges.some((edge) =>
      edge.to.node === bValue.id && graph.nodes.some((node) =>
        node.id === edge.from.node && node.name === 'mul'));
    expect(dfToSum).toBe(true);
    expect(mulToB).toBe(true);
    // every edge endpoint exists
    const allIds = new Set([...graph.nodes.map((node) => node.id), ...graph.values.map((value) => value.id)]);
    for (const edge of graph.edges) {
      expect(allIds.has(edge.from.node)).toBe(true);
      expect(allIds.has(edge.to.node)).toBe(true);
    }
  });

  it('derives semantic descriptions from the code itself', () => {
    const parsed = parse(source, 'load');
    const segments = parsed.graph.segments ?? [];
    const read = segments.find((segment) => segment.kind === 'read')!;
    const readDesc = describeSegment(parsed.graph, read);
    expect(readDesc.brief).toContain('文件读取');
    expect(readDesc.full).toContain('将 ');
    expect(readDesc.full).toContain('适用于');
    expect(readDesc.full).toContain('不可用');
    const index = segments.find((segment) => segment.kind === 'index')!;
    const indexDesc = describeSegment(parsed.graph, index);
    expect(indexDesc.brief).toContain('索引整理');
    expect(indexDesc.full).toContain('KeyError');
    const morph = segments.find((segment) => segment.kind === 'morph')!;
    const morphDesc = describeSegment(parsed.graph, morph);
    expect(morphDesc.brief).toContain('类型');
    expect(morphDesc.full).toContain('ValueError');
  });

  it('labels block edges with variable names and numbers execution stages', () => {
    const parsed = parse(source, 'load');
    const collapsed = collapseGraph(parsed.graph);
    const labeled = collapsed.edges.filter((edge) => Boolean(edge.label));
    expect(labeled.length).toBeGreaterThan(0);
    expect(labeled.some((edge) => edge.label === 'df')).toBe(true);
    const stages = collapsed.nodes.map((node) => node.stage).filter((stage): stage is number => stage !== undefined);
    expect(stages.length).toBe(collapsed.nodes.length);
    // the load chain runs in order: read (1) -> index (2) -> morph (3)
    // block names drop the redundant kind prefix — the origin tag carries it
    const byName = new Map(collapsed.nodes.map((node) => [node.name, node.stage]));
    expect(byName.get('读取并初始化')).toBe(1);
    expect(byName.get('索引整理')).toBe(2);
    expect((byName.get('df → float') ?? 0)).toBeGreaterThanOrEqual(3);
    const morphBlock = collapsed.nodes.find((node) => node.name === 'df → float');
    expect(morphBlock?.category).toBe('格式转换');
  });

  it('names blocks with specifics instead of generic labels', () => {
    const withLib = [
      'def load(path):',
      '    base = os.path.join(path, "a.xlsx")',
      '    df = pd.read_excel(base)',
      '    return df.astype(float)',
    ].join('\n');
    const parsed = parse(withLib, 'load');
    const collapsed = collapseGraph(parsed.graph);
    // 库引用块列出实际引用的模块，而不是「库引用」泛称
    const lib = collapsed.nodes.find((node) => node.methodId === 'segment:lib');
    expect(lib?.name).toBe('os');
    expect(lib?.name).not.toContain('库引用');
    // AI 解释优先于规则名
    const annotated = collapseGraph(parsed.graph, { [lib!.id.replace('blk:', '')]: '引用系统与路径模块' });
    const lib2 = annotated.nodes.find((node) => node.methodId === 'segment:lib');
    expect(lib2?.name).toBe('引用系统与路径模块');
  });

  it('appends an AI-generated module as a new segment', () => {
    const parsed = parse(source, 'load');
    const graph = parsed.graph;
    const moduleSource = [
      'def feature(xs):',
      '    s = sum(xs)',
      '    return s / len(xs)',
    ].join('\n');
    const module = parse(moduleSource, 'feature').graph;
    const beforeBlocks = (graph.segments ?? []).length;
    const beforeNodes = graph.nodes.length;
    const segmentId = appendModule(graph, module, '特征模块');
    expect((graph.segments ?? []).length).toBe(beforeBlocks + 1);
    expect(graph.nodes.length).toBe(beforeNodes + module.nodes.length);
    const segment = graph.segments!.find((item) => item.id === segmentId)!;
    expect(segment.label).toBe('特征模块');
    expect(segment.members.length).toBe(module.nodes.length);
    // all new nodes and edges reference existing ids
    const allIds = new Set([...graph.nodes.map((node) => node.id), ...graph.values.map((value) => value.id)]);
    for (const edge of graph.edges) {
      expect(allIds.has(edge.from.node)).toBe(true);
      expect(allIds.has(edge.to.node)).toBe(true);
    }
  });

  it('merges all writes into one block and names calc blocks semantically', () => {
    const source = [
      'def report(df):',
      '    a = df.sum()',
      '    print(a)',
      '    b = a / 2',
      '    print(b)',
      '    return b',
    ].join('\n');
    const parsed = parse(source, 'report');
    expect(parsed.ok).toBe(true);
    const segments = parsed.graph.segments ?? [];
    const writes = segments.filter((segment) => segment.kind === 'write');
    expect(writes).toHaveLength(1);
    expect(writes[0].size).toBe(2);
    expect(writes[0].label).toBe('写出数据（2 次）');
    const calc = segments.find((segment) => segment.kind === 'calc')!;
    expect(calc.label).toContain('数据处理：');
  });

  it('collapses to one node per segment without touching the source graph', () => {
    const parsed = parse(source, 'load');
    const before = parsed.graph.nodes.length;
    const collapsed = collapseGraph(parsed.graph);
    expect(collapsed.nodes.length).toBe((parsed.graph.segments ?? []).length);
    expect(collapsed.nodes.length).toBeLessThan(before);
    expect(parsed.graph.nodes.length).toBe(before);
    // every block keeps readable ports so the edges still connect
    for (const node of collapsed.nodes) {
      expect(node.name.length).toBeGreaterThan(0);
      expect(node.sourceRange?.start.line).toBeGreaterThan(0);
    }
    expect(collapsed.edges.length).toBeGreaterThan(0);
    expect(collapsed.values).toHaveLength(0);
  });

  it('lays collapsed blocks out in dependency layers', () => {
    const parsed = parse(source, 'load');
    const collapsed = collapseGraph(parsed.graph);
    const positions = new Map(collapsed.nodes.map((node) => [node.id, node.position]));
    for (const edge of collapsed.edges) {
      const from = positions.get(edge.from.node)!;
      const to = positions.get(edge.to.node)!;
      expect(to.y).toBeGreaterThan(from.y);
    }
  });
});

describe('workspace import scanner', () => {
  it('resolves local import and from-import edges', () => {
    const files = [
      { relPath: 'main.py', source: 'import util\nfrom pkg.math import dot\n' },
      { relPath: 'util.py', source: 'from pkg.math import dot\n' },
      { relPath: 'pkg/math.py', source: 'def dot(a, b):\n    return a * b\n' },
    ];
    const payload = JSON.stringify({ root: '.', files });
    const output = execFileSync('python', [path.join(root, 'python/scan_imports.py')], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    const graph = JSON.parse(output) as {
      nodes: unknown[];
      edges: { from: string; to: string; label: string }[];
    };
    expect(graph.nodes).toHaveLength(3);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: 'main.py', to: 'util.py', label: 'import util' }),
        expect.objectContaining({ from: 'main.py', to: 'pkg/math.py' }),
        expect.objectContaining({ from: 'util.py', to: 'pkg/math.py' }),
      ]),
    );
  });
});
