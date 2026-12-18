import { collectWarnings, foldSourceValues, setDetailLevel, syncSignature } from '../../src/core/graph';
import type { DetailLevel } from '../../src/core/graph';
import { demoGraph, demoMethods } from '../../src/core/sample';
import { enrichGraph } from '../../src/core/enrich';
import { layoutGraph } from '../../src/core/layout';
import type { FlowOrientation } from '../../src/core/layout';
import type { FileGraph, FlowGraph, MethodSpec } from '../../src/core/types';
import type { NotebookInfo } from './messages';

export type RightTab = 'params' | 'code';
export type LibraryTab = 'all' | 'builtin' | 'file';
export type ViewMode = 'flow' | 'files';
export type ToastKind = 'info' | 'warn' | 'error' | 'success';

export interface ToastItem {
  id: string;
  kind: ToastKind;
  message: string;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export type Selection =
  | { kind: 'node'; id: string }
  | { kind: 'value'; id: string }
  | { kind: 'edge'; id: string }
  /** A port dot: keeps the graph readable by following its downstream usage. */
  | { kind: 'port'; node: string; port: string; upstream?: boolean }
  | null;

export interface AppState {
  graph: FlowGraph | null;
  userMethods: MethodSpec[];
  notebook?: NotebookInfo;
  viewMode: ViewMode;
  fileGraph: FileGraph | null;
  fileRoot: string;
  selectedFile: string | null;
  filesLoading: boolean;
  fileName: string;
  filePath: string;
  documentUri: string;
  pythonVersion?: string;
  entryName: string;
  selected: Selection;
  viewport: Viewport;
  rightCollapsed: boolean;
  rightTab: RightTab;
  libraryTab: LibraryTab;
  query: string;
  dirty: boolean;
  syncing: boolean;
  applying: boolean;
  error: { message: string; kind?: string } | null;
  toasts: ToastItem[];
  past: FlowGraph[];
  future: FlowGraph[];
  fitSignal: number;
  layoutSignal: number;
  orientation: FlowOrientation;
  orientationMode: 'auto' | 'manual';
  /**
   * Minimum on-screen font size in px (9–20): what fit() guarantees the
   * viewer can read. A+/A− adjusts THIS — bigger px means text visibly
   * bigger on screen, at the cost of seeing less of the graph. Persisted.
   */
  minFontPx: number;
  /** Show the graph folded into semantic merge blocks (view only). */
  merged: boolean;
  /** Whether the user has a saved view preference for the current entry. */
  viewPrefKnown: boolean;
  /**
   * 缩放自适应层级：缩小视图时自动切 compact/minimal（隐藏解释与变量接口、
   * 放大标题），放大后还原 full。
   */
  detailLevel: DetailLevel;
  /** AI 生成的块具体解释（块 id → 短语），替代「数据处理」式泛称。 */
  annotations: Record<string, string>;
  demo: boolean;
  applyOpen: boolean;
  helpOpen: boolean;
  menuOpen: boolean;
  parsedOnce: boolean;
  cursorLine?: number;
  lastHistoryKey?: string;
  lastHistoryAt: number;
}

const MIN_FONT_PX_MIN = 9;
const MIN_FONT_PX_MAX = 20;
const MIN_FONT_PX_DEFAULT = 12;
const MIN_FONT_PX_KEY = 'flowcode.minFontPx';
const VIEW_PREF_KEY = 'flowcode.viewPref';

function readMinFontPx(): number {
  try {
    if (typeof localStorage === 'undefined') return MIN_FONT_PX_DEFAULT;
    const stored = localStorage.getItem(MIN_FONT_PX_KEY);
    const value = stored ? Number(stored) : NaN;
    if (Number.isFinite(value) && value >= MIN_FONT_PX_MIN && value <= MIN_FONT_PX_MAX) return value;
    // migrate from the old 0.6.1/0.6.2 scale knob (0.6–1.6): meaningless here
  } catch {
    // storage unavailable (private mode) — fall back to default
  }
  return MIN_FONT_PX_DEFAULT;
}

function writeMinFontPx(px: number): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(MIN_FONT_PX_KEY, String(px));
  } catch {
    // ignore
  }
}

export function clampMinFontPx(px: number): number {
  return Math.min(MIN_FONT_PX_MAX, Math.max(MIN_FONT_PX_MIN, Math.round(px)));
}

/** Remember which view (structure / merged) the user prefers for an entry. */
function viewPrefKey(state: Pick<AppState, 'fileName' | 'graph'>): string {
  return `${state.fileName}:${state.graph?.id ?? ''}`;
}

function readViewPref(state: Pick<AppState, 'fileName' | 'graph'>): { known: boolean; merged: boolean } {
  try {
    if (typeof localStorage === 'undefined') return { known: false, merged: false };
    const map = JSON.parse(localStorage.getItem(VIEW_PREF_KEY) ?? '{}') as Record<string, unknown>;
    const key = viewPrefKey(state);
    if (!Object.prototype.hasOwnProperty.call(map, key)) return { known: false, merged: false };
    return { known: true, merged: map[key] === true };
  } catch {
    return { known: false, merged: false };
  }
}

function writeViewPref(state: Pick<AppState, 'fileName' | 'graph' | 'merged'>, merged: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const map = JSON.parse(localStorage.getItem(VIEW_PREF_KEY) ?? '{}') as Record<string, unknown>;
    map[viewPrefKey(state)] = merged;
    localStorage.setItem(VIEW_PREF_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function initialState(): AppState {
  return {
    graph: null,
    userMethods: [],
    notebook: undefined,
    viewMode: 'flow',
    fileGraph: null,
    fileRoot: '',
    selectedFile: null,
    filesLoading: false,
    fileName: '未打开文件',
    filePath: '',
    documentUri: '',
    entryName: '',
    selected: null,
    viewport: { x: 80, y: 80, zoom: 1 },
    rightCollapsed: false,
    rightTab: 'params',
    libraryTab: 'all',
    query: '',
    dirty: false,
    syncing: false,
    applying: false,
    error: null,
    toasts: [],
    past: [],
    future: [],
    fitSignal: 0,
    layoutSignal: 0,
    orientation: 'vertical',
    orientationMode: 'manual',
    minFontPx: readMinFontPx(),
    merged: false,
    viewPrefKnown: false,
    detailLevel: 'full',
    annotations: {},
    demo: false,
    applyOpen: false,
    helpOpen: false,
    menuOpen: false,
    parsedOnce: false,
    lastHistoryAt: 0,
  };
}

let toastSeq = 0;
function toast(state: AppState, kind: ToastKind, message: string): ToastItem[] {
  toastSeq += 1;
  return [...state.toasts, { id: `t${toastSeq}`, kind, message }].slice(-4);
}

export type Action =
  | {
      type: 'loadGraph';
      graph: FlowGraph;
      methods: MethodSpec[];
      fileName: string;
      filePath: string;
      documentUri: string;
      pythonVersion?: string;
      fit: boolean;
      demo?: boolean;
      notebook?: NotebookInfo;
    }
  | { type: 'loadDemo' }
  | { type: 'addUserMethod'; method: MethodSpec }
  | { type: 'viewMode'; mode: ViewMode }
  | { type: 'loadFileGraph'; graph: FileGraph; root: string }
  | { type: 'selectFile'; path: string | null }
  | { type: 'filesLoading'; loading: boolean }
  | { type: 'select'; selection: Selection }
  | { type: 'viewport'; viewport: Viewport }
  | { type: 'toggleRight'; collapsed?: boolean }
  | { type: 'rightTab'; tab: RightTab }
  | { type: 'libraryTab'; tab: LibraryTab }
  | { type: 'query'; query: string }
  | { type: 'mutate'; mutate: (graph: FlowGraph) => void; history?: boolean; historyKey?: string }
  | { type: 'pushHistory'; snapshot: FlowGraph }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'toast'; kind: ToastKind; message: string }
  | { type: 'dismissToast'; id: string }
  | { type: 'parseStart' }
  | { type: 'parseEnd' }
  | { type: 'error'; message: string; kind?: string }
  | { type: 'dirty'; dirty: boolean }
  | { type: 'fit' }
  | { type: 'reflow'; width: number; height: number; orientation: FlowOrientation }
  | { type: 'detail'; level: DetailLevel }
  | { type: 'annotations'; annotations: Record<string, string> }
  | { type: 'minFont'; px: number }
  | { type: 'orientation'; orientation: FlowOrientation; mode: 'auto' | 'manual' }
  | { type: 'merged'; merged: boolean }
  | { type: 'applyOpen'; open: boolean }
  | { type: 'helpOpen'; open: boolean }
  | { type: 'menuOpen'; open: boolean }
  | { type: 'applied' }
  | { type: 'cursor'; line: number }
  | { type: 'setApplying'; applying: boolean }
  | { type: 'entryName'; name: string };

function selectionAlive(graph: FlowGraph, selection: Selection): boolean {
  if (!selection) return true;
  if (selection.kind === 'edge') return graph.edges.some((edge) => edge.id === selection.id);
  if (selection.kind === 'port') {
    const node = graph.nodes.find((item) => item.id === selection.node);
    if (!node) return graph.values.some((item) => item.id === selection.node);
    return [...node.inputs, ...node.outputs].some((port) => port.id === selection.port);
  }
  // merged-view selections point at blocks (`blk:<segmentId>`), which live
  // in graph.segments rather than among nodes/values
  if (selection.id.startsWith('blk:')) {
    return Boolean(graph.segments?.some((segment) => `blk:${segment.id}` === selection.id));
  }
  return [...graph.nodes, ...graph.values].some((item) => item.id === selection.id);
}

function withHistory(state: AppState, next: FlowGraph, historyKey?: string): Pick<AppState, 'past' | 'future' | 'lastHistoryKey' | 'lastHistoryAt'> {
  const now = Date.now();
  const coalesce = Boolean(historyKey) && historyKey === state.lastHistoryKey && now - state.lastHistoryAt < 700;
  return {
    past: coalesce ? state.past : [...state.past, structuredClone(state.graph!)].slice(-80),
    future: [],
    lastHistoryKey: historyKey,
    lastHistoryAt: now,
  };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'loadGraph': {
      // 记住这个入口上次用的视图（结构 / 按功能合并），下次直接打开成那样
      const next: AppState = {
        ...state,
        graph: action.graph,
        userMethods: action.methods,
        notebook: action.notebook,
        viewMode: 'flow',
        fileName: action.fileName,
        filePath: action.filePath,
        documentUri: action.documentUri,
        pythonVersion: action.pythonVersion,
        entryName: action.graph.name,
        selected: null,
        dirty: false,
        syncing: false,
        error: null,
        past: [],
        future: [],
        fitSignal: state.fitSignal + (action.fit ? 1 : 0),
        layoutSignal: state.layoutSignal + 1,
        parsedOnce: true,
        applyOpen: false,
        demo: action.demo ?? false,
      };
      const pref = readViewPref(next);
      next.merged = pref.merged;
      next.viewPrefKnown = pref.known;
      next.detailLevel = 'full';
      setDetailLevel('full');
      next.annotations = {};
      return next;
    }
    case 'addUserMethod':
      return {
        ...state,
        userMethods: [...state.userMethods.filter((method) => method.id !== action.method.id), action.method],
        libraryTab: 'file',
      };
    case 'loadDemo': {
      const methods = demoMethods();
      const graph = enrichGraph(demoGraph(), methods);
      return {
        ...state,
        graph,
        userMethods: methods,
        notebook: undefined,
        viewMode: 'flow',
        fileName: 'demo.py',
        filePath: '',
        documentUri: '',
        pythonVersion: '3.13',
        entryName: 'main',
        selected: { kind: 'node', id: graph.nodes[0]?.id ?? '' },
        dirty: false,
        syncing: false,
        error: null,
        past: [],
        future: [],
        fitSignal: state.fitSignal + 1,
        layoutSignal: state.layoutSignal + 1,
        parsedOnce: true,
        demo: true,
      };
    }
    case 'select':
      return { ...state, selected: action.selection };
    case 'viewMode':
      return { ...state, viewMode: action.mode, selected: null };
    case 'loadFileGraph':
      return {
        ...state,
        fileGraph: action.graph,
        fileRoot: action.root,
        selectedFile: action.graph.nodes[0]?.path ?? null,
        filesLoading: false,
        viewMode: 'files',
        selected: null,
      };
    case 'selectFile':
      return { ...state, selectedFile: action.path };
    case 'filesLoading':
      return { ...state, filesLoading: action.loading };
    case 'viewport':
      return { ...state, viewport: action.viewport };
    case 'toggleRight':
      return { ...state, rightCollapsed: action.collapsed ?? !state.rightCollapsed };
    case 'rightTab':
      return { ...state, rightTab: action.tab, rightCollapsed: false };
    case 'libraryTab':
      return { ...state, libraryTab: action.tab };
    case 'query':
      return { ...state, query: action.query };
    case 'mutate': {
      if (!state.graph) return state;
      const graph = structuredClone(state.graph);
      action.mutate(graph);
      foldSourceValues(graph);
      syncSignature(graph);
      graph.warnings = collectWarnings(graph);
      const history = action.history === false ? {} : withHistory(state, graph, action.historyKey);
      const selectedStillExists = selectionAlive(graph, state.selected);
      return {
        ...state,
        graph,
        ...history,
        dirty: true,
        selected: selectedStillExists ? state.selected : null,
      };
    }
    case 'pushHistory':
      if (!state.graph) return state;
      return {
        ...state,
        past: [...state.past, action.snapshot].slice(-80),
        future: [],
        dirty: true,
      };
    case 'undo': {
      if (!state.graph || !state.past.length) return state;
      const previous = state.past[state.past.length - 1];
      return {
        ...state,
        graph: previous,
        past: state.past.slice(0, -1),
        future: [structuredClone(state.graph), ...state.future].slice(0, 80),
        dirty: true,
        selected: null,
      };
    }
    case 'redo': {
      if (!state.graph || !state.future.length) return state;
      const next = state.future[0];
      return {
        ...state,
        graph: next,
        past: [...state.past, structuredClone(state.graph)].slice(-80),
        future: state.future.slice(1),
        dirty: true,
        selected: null,
      };
    }
    case 'toast':
      return { ...state, toasts: toast(state, action.kind, action.message) };
    case 'dismissToast':
      return { ...state, toasts: state.toasts.filter((t) => t.id !== action.id) };
    case 'parseStart':
      return { ...state, syncing: true };
    case 'parseEnd':
      return { ...state, syncing: false };
    case 'error':
      if (!action.message) return { ...state, syncing: false, applying: false, error: null };
      return { ...state, syncing: false, applying: false, error: { message: action.message, kind: action.kind } };
    case 'dirty':
      return { ...state, dirty: action.dirty };
    case 'fit':
      return { ...state, fitSignal: state.fitSignal + 1 };
    case 'reflow': {
      if (!state.graph) return state;
      const graph = structuredClone(state.graph);
      layoutGraph(graph, { width: action.width, height: action.height, orientation: action.orientation });
      return {
        ...state,
        graph,
        orientation: action.orientation,
        fitSignal: state.fitSignal + 1,
      };
    }
    case 'minFont': {
      const px = clampMinFontPx(action.px);
      if (px === state.minFontPx) return state;
      writeMinFontPx(px);
      // 只影响 fit 的可读下限（不重排布局）；FlowCanvas 会让缩放立即跟手
      return { ...state, minFontPx: px, fitSignal: state.fitSignal + 1 };
    }
    case 'detail': {
      if (action.level === state.detailLevel) return state;
      setDetailLevel(action.level);
      // 几何随层级变化：重排布局，但保留当前缩放（不 fit）
      return { ...state, detailLevel: action.level, layoutSignal: state.layoutSignal + 1 };
    }
    case 'annotations':
      if (!Object.keys(action.annotations).length) return state;
      return { ...state, annotations: { ...state.annotations, ...action.annotations } };
    case 'orientation':
      return { ...state, orientation: action.orientation, orientationMode: action.mode };
    case 'merged': {
      const next = { ...state, merged: action.merged, fitSignal: state.fitSignal + 1 };
      writeViewPref(next, action.merged);
      return next;
    }
    case 'applyOpen':
      return { ...state, applyOpen: action.open };
    case 'helpOpen':
      return { ...state, helpOpen: action.open };
    case 'menuOpen':
      return { ...state, menuOpen: action.open };
    case 'applied':
      return {
        ...state,
        dirty: false,
        applying: false,
        applyOpen: false,
        toasts: toast(state, 'success', '已写入编辑器，Ctrl+S 保存文件。'),
      };
    case 'cursor':
      return { ...state, cursorLine: action.line };
    case 'setApplying':
      return { ...state, applying: action.applying };
    case 'entryName':
      return { ...state, entryName: action.name };
    default:
      return state;
  }
}
