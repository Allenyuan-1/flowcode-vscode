import { nodeHeight, NODE_WIDTH, removeNodes, uid } from './graph';
import type { FlowEdge, FlowGraph, MethodNode, Port, PortType, Segment } from './types';
import { describeSegment } from './describe';

const ROW_GAP = 44;
const LAYER_GAP = 96;
const MAX_ROW_WIDTH = 1320;

/**
 * Fold a flow graph down to its semantic segments.
 *
 * The result is a *view* graph: every segment becomes one block node, and the
 * edges between segments become plain method-to-method edges. It renders with
 * the normal canvas, so layout, zoom and fit all keep working — and code
 * generation never sees it, because the original graph is left untouched.
 */
/**
 * 折叠成语义块视图。`annotations` 是 AI 生成的具体解释（块 id → 短语），
 * 有就用它当块名；没有就退回规则名——库引用块直接列出引用了哪些模块。
 */
export function collapseGraph(graph: FlowGraph, annotations?: Record<string, string>): FlowGraph {
  const segments = graph.segments ?? [];
  if (!segments.length) return graph;

  const owner = new Map<string, string>();
  for (const segment of segments) {
    for (const member of segment.members) owner.set(member, segment.id);
  }

  const nodes: MethodNode[] = segments.map((segment, index) => {
    const id = blockId(segment.id);
    const description = describeSegment(graph, segment);
    return {
      id,
      key: id,
      methodId: `segment:${segment.kind}`,
      // 块名 = 具体解释（AI 或规则），不要「数据处理」这类泛称
      name: blockName(graph, segment, annotations),
      qualifiedName: segment.kind,
      kind: 'method',
      // 块卡片直接携带从代码推导的语义：输出 ← 输入 · 算法
      effect: description.brief,
      category: blockKindLabel(segment.kind),
      origin: 'builtin',
      inputs: segment.inputs.map((port, i) => toPort(`${id}:in:${i}`, port.name, port.type)),
      outputs: segment.outputs.map((port, i) => toPort(`${id}:out:${i}`, port.name, port.type)),
      position: { x: 0, y: 0 },
      order: index,
      sourceRange: {
        start: { line: segment.startLine, character: 0 },
        end: { line: segment.endLine, character: 0 },
      },
    };
  });

  const byId = new Map(nodes.map((node) => [node.id, node]));
  // 块间边按「变量名」建边：同名端口之间各一条，边带变量名标签，
  // 数据从哪个变量流到哪个变量一目了然
  const edges: FlowEdge[] = [];
  const seen = new Set<string>();
  const memberById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const edge of graph.edges) {
    const fromSegment = owner.get(edge.from.node);
    const toSegment = owner.get(edge.to.node);
    if (!fromSegment || !toSegment || fromSegment === toSegment) continue;
    const source = memberById.get(edge.from.node);
    const target = memberById.get(edge.to.node);
    const name = source?.outputs.find((port) => port.id === edge.from.port)?.name
      ?? target?.inputs.find((port) => port.id === edge.to.port)?.name;
    if (!name) continue;
    const key = `${fromSegment}->${toSegment}->${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const from = byId.get(blockId(fromSegment));
    const to = byId.get(blockId(toSegment));
    const fromPort = from?.outputs.find((port) => port.name === name);
    const toPort = to?.inputs.find((port) => port.name === name);
    if (!fromPort || !toPort) continue;
    edges.push({
      id: `e:${key}`,
      from: { node: from!.id, port: fromPort.id },
      to: { node: to!.id, port: toPort.id },
      label: name,
    });
  }

  // 执行阶段编号：沿块间依赖做拓扑分层，同层同阶段（1 起）
  const stageOf = new Map<string, number>();
  {
    const indegree = new Map(nodes.map((node) => [node.id, 0]));
    for (const edge of edges) indegree.set(edge.to.node, (indegree.get(edge.to.node) ?? 0) + 1);
    const children = new Map<string, string[]>();
    for (const edge of edges) {
      if (!children.has(edge.from.node)) children.set(edge.from.node, []);
      children.get(edge.from.node)!.push(edge.to.node);
    }
    const ready = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0);
    let stage = 1;
    while (ready.length) {
      const next: string[] = [];
      for (const node of ready) {
        stageOf.set(node.id, stage);
        for (const child of children.get(node.id) ?? []) {
          indegree.set(child, (indegree.get(child) ?? 1) - 1);
          if ((indegree.get(child) ?? 0) === 0) next.push(child);
        }
      }
      ready.length = 0;
      ready.push(...next.map((id) => byId.get(id)!).filter(Boolean));
      stage += 1;
    }
    for (const node of nodes) {
      if (!stageOf.has(node.id)) stageOf.set(node.id, 1);
      node.stage = stageOf.get(node.id);
    }
  }

  const result: FlowGraph = {
    ...graph,
    id: `${graph.id}:blocks`,
    name: `${graph.name} · 合并`,
    nodes,
    values: [],
    edges,
    regions: undefined,
  };
  layoutBlocks(result, segments);
  return result;
}

/**
 * Depth-based layered layout for blocks: independent blocks share a layer
 * (side by side), rows wrap when they get too wide.
 */
function layoutBlocks(graph: FlowGraph, segments: Segment[]): void {
  const depth = new Map<string, number>(graph.nodes.map((node) => [node.id, 0]));
  for (let pass = 0; pass < graph.nodes.length; pass += 1) {
    let changed = false;
    for (const edge of graph.edges) {
      const next = Math.min(graph.nodes.length, (depth.get(edge.from.node) ?? 0) + 1);
      if (next > (depth.get(edge.to.node) ?? 0)) {
        depth.set(edge.to.node, next);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const layers = new Map<number, MethodNode[]>();
  for (const node of graph.nodes) {
    const level = depth.get(node.id) ?? 0;
    if (!layers.has(level)) layers.set(level, []);
    layers.get(level)!.push(node);
  }

  const levels = [...layers.keys()].sort((a, b) => a - b);
  let y = 0;
  for (const level of levels) {
    const row = layers.get(level)!.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const perRow = Math.max(1, Math.floor((MAX_ROW_WIDTH + ROW_GAP) / (NODE_WIDTH() + ROW_GAP)));
    for (let i = 0; i < row.length; i += perRow) {
      const chunk = row.slice(i, i + perRow);
      const height = Math.max(...chunk.map((node) => nodeHeight(node)));
      const width = chunk.length * NODE_WIDTH() + (chunk.length - 1) * ROW_GAP;
      let x = -width / 2;
      for (const node of chunk) {
        node.position = { x, y: y + (height - nodeHeight(node)) / 2 };
        x += NODE_WIDTH() + ROW_GAP;
      }
      y += height + (i + perRow >= row.length ? LAYER_GAP : ROW_GAP);
    }
  }
  void segments;
}

function blockId(segmentId: string): string {
  return `blk:${segmentId}`;
}

function blockKindLabel(kind: string): string {
  switch (kind) {
    case 'init': case 'read': return '读取并初始化';
    case 'lib': return '库引用';
    case 'io': case 'write': return '写出数据';
    case 'morph': return '格式转换';
    case 'index': return '索引整理';
    case 'shape': return '形状重构';
    default: return '数据处理';
  }
}

/** 块的显示名：优先具体解释（AI 或规则），绝不落回「数据处理」式泛称。 */
function blockName(graph: FlowGraph, segment: Segment, annotations?: Record<string, string>): string {
  const note = annotations?.[segment.id]?.trim();
  if (note) return note;
  if (segment.kind === 'lib') {
    // 引用什么方法：列出实际引用的模块（os、pandas…），而不是「库引用」
    const modules = [...new Set(
      segment.members
        .map((memberId) => graph.nodes.find((node) => node.id === memberId))
        .filter((node): node is MethodNode => Boolean(node))
        .map((node) => (node.callee ?? '').split('.')[0])
        .filter(Boolean),
    )];
    return modules.length ? modules.join('、') : segment.label;
  }
  const bare = segment.label.replace(/^[^：:]+[：:]\s*/, '');
  // 全运算符块：「数值计算」泛称 → 列出实际运算（方差、开方…）
  if (bare === '数值计算') {
    const ops = [...new Set(
      segment.members
        .map((memberId) => graph.nodes.find((node) => node.id === memberId))
        .filter((node): node is MethodNode => Boolean(node))
        .map((node) => node.name)
        .filter(Boolean),
    )].slice(0, 4);
    return ops.length ? ops.join('、') : bare;
  }
  return bare;
}

function toPort(id: string, name: string, type: string): Port {
  return { id, name, type: (type || 'any') as PortType };
}

/**
 * Append an AI-generated module (a parsed snippet graph) to the flow as a new
 * segment. Free variables become value pills for the user to wire; the new
 * block shows up in the merged view with the given label.
 */
export function appendModule(graph: FlowGraph, module: FlowGraph, label: string): string {
  const nodeIdMap = new Map<string, string>();
  const nodePortMap = new Map<string, string>();
  for (const node of module.nodes) {
    const id = uid('n');
    nodeIdMap.set(node.id, id);
    node.inputs.forEach((port, index) => nodePortMap.set(port.id, `${id}:in:${index}`));
    node.outputs.forEach((port, index) => nodePortMap.set(port.id, `${id}:out:${index}`));
    graph.nodes.push({
      ...node,
      id,
      key: id,
      inputs: node.inputs.map((port, index) => ({ ...port, id: `${id}:in:${index}` })),
      outputs: node.outputs.map((port, index) => ({ ...port, id: `${id}:out:${index}` })),
    });
  }
  const valueIdMap = new Map<string, string>();
  for (const value of module.values) {
    const id = uid('v');
    valueIdMap.set(value.id, id);
    graph.values.push({ ...value, id, key: id });
  }
  for (const edge of module.edges) {
    const fromNode = nodeIdMap.get(edge.from.node);
    const toNode = nodeIdMap.get(edge.to.node);
    const fromValue = valueIdMap.get(edge.from.node);
    const toValue = valueIdMap.get(edge.to.node);
    const from = fromNode
      ? { node: fromNode, port: nodePortMap.get(edge.from.port) ?? edge.from.port }
      : fromValue ? { node: fromValue, port: `${fromValue}:out` } : null;
    const to = toNode
      ? { node: toNode, port: nodePortMap.get(edge.to.port) ?? edge.to.port }
      : toValue ? { node: toValue, port: `${toValue}:in` } : null;
    if (!from || !to) continue;
    graph.edges.push({ id: uid('e'), from, to });
  }
  const segment: Segment = {
    id: uid('s'),
    kind: 'calc',
    label,
    members: [...nodeIdMap.values()],
    names: module.nodes.map((node) => node.name),
    startLine: 0,
    endLine: 0,
    size: module.nodes.length,
    inputs: [],
    outputs: [],
  };
  graph.segments = [...(graph.segments ?? []), segment];
  return segment.id;
}

/** True when the graph carries merge blocks at all. */
export function canCollapse(graph: FlowGraph | null | undefined): boolean {
  return Boolean(graph?.segments?.length);
}

/** Member method nodes of a block, in source order. */
export function segmentMembers(graph: FlowGraph, segment: Segment): MethodNode[] {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  return segment.members.map((id) => byId.get(id)).filter((node): node is MethodNode => Boolean(node));
}

/**
 * Refresh segments after nodes were removed: drop dangling members, remove
 * empty blocks, and recompute block ports from the remaining cross-block
 * edges (mirrors the port aggregation in parse_flow.py).
 */
export function pruneSegments(graph: FlowGraph, removedIds: Set<string>): void {
  const segments = graph.segments ?? [];
  if (!segments.length) return;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const alive: Segment[] = [];
  for (const segment of segments) {
    const members = segment.members.filter((id) => !removedIds.has(id));
    if (!members.length) continue;
    alive.push({ ...segment, members, size: members.length });
  }
  const owner = new Map<string, number>();
  alive.forEach((segment, index) => segment.members.forEach((id) => owner.set(id, index)));
  const ins = alive.map(() => new Map<string, string>());
  const outs = alive.map(() => new Map<string, string>());
  for (const edge of graph.edges) {
    const ia = owner.get(edge.from.node);
    const ib = owner.get(edge.to.node);
    if (ia === undefined || ib === undefined || ia === ib) continue;
    const source = byId.get(edge.from.node);
    const target = byId.get(edge.to.node);
    if (source?.outputs[0]) outs[ia].set(source.outputs[0].name, source.outputs[0].type);
    if (target?.inputs[0]) ins[ib].set(target.inputs[0].name, target.inputs[0].type);
  }
  alive.forEach((segment, index) => {
    segment.inputs = [...ins[index].entries()].map(([name, type]) => ({ name, type }));
    segment.outputs = [...outs[index].entries()].map(([name, type]) => ({ name, type }));
    segment.names = segment.members.map((id) => byId.get(id)?.name ?? '');
    const starts = segment.members
      .map((id) => byId.get(id)?.sourceRange?.start.line)
      .filter((line): line is number => line !== undefined);
    const ends = segment.members
      .map((id) => byId.get(id)?.sourceRange?.end.line)
      .filter((line): line is number => line !== undefined);
    if (starts.length) segment.startLine = Math.min(...starts);
    if (ends.length) segment.endLine = Math.max(...ends);
  });
  graph.segments = alive.length ? alive : undefined;
}

/**
 * A mini graph holding one block's members, their boundary values and the
 * edges among them — used to render the block's code for AI adjustment.
 */
export function blockSubGraph(graph: FlowGraph, segment: Segment): FlowGraph {
  const memberIds = new Set(segment.members);
  const nodes = graph.nodes.filter((node) => memberIds.has(node.id));
  const boundaryValues = graph.values.filter(
    (value) => !value.hidden && graph.edges.some((edge) =>
      (memberIds.has(edge.from.node) && edge.to.node === value.id) ||
      (memberIds.has(edge.to.node) && edge.from.node === value.id)),
  );
  const valueIds = new Set(boundaryValues.map((value) => value.id));
  const edges = graph.edges.filter((edge) =>
    (memberIds.has(edge.from.node) && memberIds.has(edge.to.node)) ||
    (memberIds.has(edge.from.node) && valueIds.has(edge.to.node)) ||
    (valueIds.has(edge.from.node) && memberIds.has(edge.to.node)));
  const params = boundaryValues
    .filter((value) => graph.edges.some((edge) => edge.from.node === value.id && memberIds.has(edge.to.node)))
    .map((value) => ({ name: value.name, type: value.type, annotation: value.annotation }));
  const returns = boundaryValues
    .filter((value) => graph.edges.some((edge) => edge.to.node === value.id && memberIds.has(edge.from.node)))
    .map((value) => ({ name: value.name, type: value.type, annotation: value.annotation }));
  return {
    version: 1,
    id: `block:${segment.id}`,
    name: 'block',
    doc: segment.label,
    language: 'python',
    entryKind: 'function',
    params,
    returns,
    returnType: returns[0]?.type,
    nodes,
    values: boundaryValues,
    edges,
    warnings: [],
    segments: undefined,
    regions: undefined,
  };
}

/**
 * Replace a block's members with nodes from another graph (e.g. the parsed
 * result of an AI adjustment). Boundary edges are rewired by port NAME:
 * free variables in the replacement bind to the values that fed the old
 * members, and replacement outputs bind to the old consumers.
 */
export function replaceBlockMembers(graph: FlowGraph, segment: Segment, replacement: FlowGraph): void {
  const memberIds = new Set(segment.members);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));

  // remember how the block was wired to the outside world, keyed by port name
  const inByName = new Map<string, { node: string; port: string }>();
  const outByName = new Map<string, { node: string; port: string }>();
  for (const edge of graph.edges) {
    const fromIn = memberIds.has(edge.from.node);
    const toIn = memberIds.has(edge.to.node);
    if (fromIn === toIn) continue;
    if (fromIn) {
      const source = byId.get(edge.from.node);
      const port = source?.outputs.find((item) => item.id === edge.from.port);
      if (port) outByName.set(port.name, { node: edge.to.node, port: edge.to.port });
    } else {
      const target = byId.get(edge.to.node);
      const port = target?.inputs.find((item) => item.id === edge.to.port);
      if (port) inByName.set(port.name, { node: edge.from.node, port: edge.from.port });
    }
  }

  removeNodes(graph, [...memberIds]);

  // clone the replacement with fresh ids; ports are re-keyed to their owner
  const nodeIdMap = new Map<string, string>();
  const nodePortMap = new Map<string, string>();
  for (const node of replacement.nodes) {
    const id = uid('n');
    nodeIdMap.set(node.id, id);
    node.inputs.forEach((port, index) => nodePortMap.set(port.id, `${id}:in:${index}`));
    node.outputs.forEach((port, index) => nodePortMap.set(port.id, `${id}:out:${index}`));
    graph.nodes.push({
      ...node,
      id,
      key: id,
      inputs: node.inputs.map((port, index) => ({ ...port, id: `${id}:in:${index}` })),
      outputs: node.outputs.map((port, index) => ({ ...port, id: `${id}:out:${index}` })),
    });
  }
  const valueIdMap = new Map<string, string>();
  const valuePortMap = new Map<string, string>();
  for (const value of replacement.values) {
    const id = uid('v');
    valueIdMap.set(value.id, id);
    valuePortMap.set(`${value.id}:out`, `${id}:out`);
    valuePortMap.set(`${value.id}:in`, `${id}:in`);
  }

  // classify replacement values: inputs bind to outside feeders, outputs
  // bind to outside consumers, intermediates stay inside
  const consumed = new Set(replacement.values
    .filter((value) => replacement.edges.some((edge) => edge.to.node === value.id))
    .map((value) => value.id));
  const produced = new Set(replacement.values
    .filter((value) => replacement.edges.some((edge) => edge.from.node === value.id))
    .map((value) => value.id));

  for (const value of replacement.values) {
    const isOutput = consumed.has(value.id) && !produced.has(value.id);
    const isInput = produced.has(value.id) && !consumed.has(value.id);
    if (isInput && inByName.has(value.name)) continue; // binds to the outside feeder
    if (isOutput && outByName.has(value.name)) continue; // binds to the outside consumer
    graph.values.push({ ...value, id: valueIdMap.get(value.id)!, key: valueIdMap.get(value.id)! });
  }

  for (const edge of replacement.edges) {
    const fromNode = nodeIdMap.get(edge.from.node);
    const toNode = nodeIdMap.get(edge.to.node);
    const fromValue = valueIdMap.get(edge.from.node);
    const toValue = valueIdMap.get(edge.to.node);
    let from: { node: string; port: string } | null = null;
    let to: { node: string; port: string } | null = null;
    if (fromNode) from = { node: fromNode, port: nodePortMap.get(edge.from.port) ?? edge.from.port };
    else if (fromValue) {
      const value = replacement.values.find((item) => item.id === edge.from.node)!;
      // an input value in the replacement binds to the outside feeder
      // that used to feed the old member input of the same name
      const outside = inByName.get(value.name);
      if (outside) from = outside;
      else from = { node: fromValue, port: `${fromValue}:out` };
    }
    if (toNode) to = { node: toNode, port: nodePortMap.get(edge.to.port) ?? edge.to.port };
    else if (toValue) {
      const value = replacement.values.find((item) => item.id === edge.to.node)!;
      // an output value in the replacement binds to the outside consumer
      // that used to read the old member output of the same name
      const outside = outByName.get(value.name);
      if (outside) to = outside;
      else to = { node: toValue, port: `${toValue}:in` };
    }
    if (!from || !to) continue;
    graph.edges.push({ id: uid('e'), from, to });
  }

  // the replacement nodes continue this segment's story
  const seg = (graph.segments ?? []).find((item) => item.id === segment.id);
  if (seg) seg.members = [...nodeIdMap.values()];

  pruneSegments(graph, memberIds);
}
