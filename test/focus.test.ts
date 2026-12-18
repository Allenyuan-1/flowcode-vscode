import { describe, expect, it } from 'vitest';
import { demoGraph } from '../src/core/sample';
import { computeFocus } from '../webview/src/focus';

const output = { kind: 'port', node: 'demo-normalize', port: 'demo-normalize:out:0', upstream: true } as const;

describe('port tracing', () => {
  it('includes folded constants and function inputs but excludes consumers', () => {
    const graph = demoGraph();
    const before = JSON.stringify(graph);
    const focus = computeFocus(graph, output);
    expect(focus.chain.map(item => [item.id, item.depth])).toEqual([['demo-normalize', 0], ['demo-add', 1]]);
    for (const source of ['normalize.scale = 2.0', 'add.a = x', 'add.b = y']) expect(focus.summary).toContain(source);
    expect(focus.nodes.has('demo-out')).toBe(false);
    expect(JSON.stringify(graph)).toBe(before);
  });

  it('isolates one input even if it has no wire', () => {
    const graph = demoGraph();
    const first = computeFocus(graph, { ...output, port: 'demo-normalize:in:0' });
    expect(first.summary).not.toContain('2.0');
    expect(first.chain.map(item => item.id)).toEqual(['demo-add']);
    const second = computeFocus(graph, { ...output, port: 'demo-normalize:in:1' });
    expect(second.summary).toBe('来源：normalize.scale = 2.0');
    expect(second.edges.size).toBe(0);
    graph.nodes[1].inputs[1].defaultValue = undefined;
    graph.nodes[1].inputs[1].optional = false;
    expect(computeFocus(graph, { ...output, port: 'demo-normalize:in:1' }).summary).toContain('未连接');
  });

  it('keeps both links to a shared source and terminates on cycles', () => {
    const graph = demoGraph();
    const [add, normalize] = graph.nodes;
    graph.edges.push(
      { id: 'shared', from: { node: add.id, port: add.outputs[0].id }, to: { node: normalize.id, port: normalize.inputs[1].id } },
      { id: 'loop', from: output, to: { node: add.id, port: add.inputs[0].id } },
    );
    const focus = computeFocus(graph, output);
    expect(focus.chain).toHaveLength(2);
    expect(focus.edges.size).toBe(3);
    expect([...focus.follow]).toEqual(['loop']);
    expect(focus.summary).not.toContain('2.0');
  });

  it('includes the final returned value in downstream uses', () => {
    const focus = computeFocus(demoGraph(), { ...output, upstream: false });
    expect(focus.chain.map(item => item.id)).toEqual(['demo-out']);
  });
});
