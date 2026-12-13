import { stdin, stdout } from 'node:process';
import {
  renderDiagram,
  stripAnsi,
  type DiagramModel,
  type DiagramNode,
} from './terminal-diagram.js';

export interface TuiDocument {
  id: string;
  label: string;
  model: DiagramModel;
}

export interface TuiState {
  documents: TuiDocument[];
  docIndex: number;
  selectedNodeId?: string;
  hideUnchanged: boolean;
  showHelp: boolean;
  statusMessage?: string;
  refreshing: boolean;
}

export type TuiEffect = 'none' | 'quit' | 'refresh';

export function activeDocument(state: TuiState): TuiDocument | undefined {
  return state.documents[state.docIndex];
}

export function visibleNodesByLane(model: DiagramModel, hideUnchanged: boolean): DiagramNode[][] {
  const nodes = hideUnchanged ? model.nodes.filter(n => !n.unchanged) : model.nodes;
  const rows: DiagramNode[][] = [];
  for (const lane of model.lanes) {
    const laneNodes = nodes.filter(n => n.laneId === lane.id);
    if (laneNodes.length) rows.push(laneNodes);
  }
  return rows;
}

function firstVisibleNodeId(doc: TuiDocument | undefined, hideUnchanged: boolean): string | undefined {
  if (!doc) return undefined;
  const rows = visibleNodesByLane(doc.model, hideUnchanged);
  return rows[0]?.[0]?.id;
}

export function createTuiState(
  documents: TuiDocument[],
  options: { hideUnchanged?: boolean; statusMessage?: string } = {},
): TuiState {
  const hideUnchanged = Boolean(options.hideUnchanged);
  const docIndex = 0;
  return {
    documents,
    docIndex,
    selectedNodeId: firstVisibleNodeId(documents[docIndex], hideUnchanged),
    hideUnchanged,
    showHelp: false,
    statusMessage: options.statusMessage,
    refreshing: false,
  };
}

export function normalizeSelection(state: TuiState): TuiState {
  const doc = activeDocument(state);
  if (!doc) return { ...state, selectedNodeId: undefined };
  const flat = visibleNodesByLane(doc.model, state.hideUnchanged).flat();
  if (!flat.length) return { ...state, selectedNodeId: undefined };
  if (state.selectedNodeId && flat.some(n => n.id === state.selectedNodeId)) return state;
  return { ...state, selectedNodeId: flat[0]!.id };
}

export function handleTuiKey(state: TuiState, rawKey: string): { state: TuiState; effect: TuiEffect } {
  if (rawKey === 'q' || rawKey === 'Q' || rawKey === '\x03' || rawKey === '\x1b') {
    return { state, effect: 'quit' };
  }
  if (rawKey === '?') {
    return { state: { ...state, showHelp: !state.showHelp }, effect: 'none' };
  }
  if (rawKey === 'r' || rawKey === 'R') {
    return { state, effect: 'refresh' };
  }
  if (rawKey === 'u' || rawKey === 'U') {
    const doc = activeDocument(state);
    if (doc?.model.kind !== 'plan') return { state, effect: 'none' };
    const next = normalizeSelection({ ...state, hideUnchanged: !state.hideUnchanged, statusMessage: undefined });
    return { state: next, effect: 'none' };
  }
  if ((rawKey === ']' || rawKey === '[' || rawKey === 'e' || rawKey === 'E') && state.documents.length > 1) {
    const delta = rawKey === '[' ? -1 : 1;
    const docIndex = (state.docIndex + delta + state.documents.length) % state.documents.length;
    const nextDoc = state.documents[docIndex];
    return {
      state: {
        ...state,
        docIndex,
        selectedNodeId: firstVisibleNodeId(nextDoc, state.hideUnchanged),
        statusMessage: undefined,
      },
      effect: 'none',
    };
  }

  const doc = activeDocument(state);
  if (!doc) return { state, effect: 'none' };
  const lanes = visibleNodesByLane(doc.model, state.hideUnchanged);
  const flat = lanes.flat();
  if (!flat.length) return { state, effect: 'none' };

  const currentId = state.selectedNodeId ?? flat[0]!.id;
  const flatIdx = Math.max(0, flat.findIndex(n => n.id === currentId));

  // Sequential / horizontal movement
  if (rawKey === '\t' || rawKey === '\x1b[C' || rawKey === 'l' || rawKey === 'L') {
    const nextNode = flat[(flatIdx + 1) % flat.length]!;
    return { state: { ...state, selectedNodeId: nextNode.id }, effect: 'none' };
  }
  if (rawKey === '\x1b[Z' || rawKey === '\x1b[D' || rawKey === 'h' || rawKey === 'H') {
    const nextNode = flat[(flatIdx - 1 + flat.length) % flat.length]!;
    return { state: { ...state, selectedNodeId: nextNode.id }, effect: 'none' };
  }

  // Vertical lane jump
  if (rawKey === '\x1b[B' || rawKey === 'j' || rawKey === 'J' || rawKey === '\x1b[A' || rawKey === 'k' || rawKey === 'K') {
    const down = rawKey === '\x1b[B' || rawKey === 'j' || rawKey === 'J';
    let laneIdx = 0;
    let colIdx = 0;
    for (let i = 0; i < lanes.length; i++) {
      const idx = lanes[i]!.findIndex(n => n.id === currentId);
      if (idx !== -1) {
        laneIdx = i;
        colIdx = idx;
        break;
      }
    }
    const nextLaneIdx = (laneIdx + (down ? 1 : -1) + lanes.length) % lanes.length;
    const targetLane = lanes[nextLaneIdx]!;
    const targetNode = targetLane[Math.min(colIdx, targetLane.length - 1)]!;
    return { state: { ...state, selectedNodeId: targetNode.id }, effect: 'none' };
  }

  return { state, effect: 'none' };
}

function truncateLine(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  if (max <= 1) return chars.slice(0, max).join('');
  return chars.slice(0, max - 1).join('') + '…';
}

function padVisible(text: string, width: number): string {
  const len = [...stripAnsi(text)].length;
  return len >= width ? text : text + ' '.repeat(width - len);
}

function renderInspector(
  model: DiagramModel,
  node: DiagramNode | undefined,
  width: number,
  color: boolean,
): string[] {
  const wrap = (code: string, text: string) => (color && text ? `\x1b[${code}m${text}\x1b[0m` : text);
  const boxWidth = Math.max(36, width - 2);
  const inner = boxWidth - 2;
  const border = (text: string) => wrap('90', text);

  if (!node) {
    return [
      ' ' + border('╭' + '─'.repeat(inner) + '╮'),
      ' ' + border('│') + ' ' + padVisible(wrap('2', 'No resource selected.'), inner - 1) + border('│'),
      ' ' + border('╰' + '─'.repeat(inner) + '╯'),
    ];
  }

  const nodeById = new Map(model.nodes.map(n => [n.id, n]));
  const incoming = model.edges.filter(e => e.to === node.id).map(e => nodeById.get(e.from)?.title).filter(Boolean) as string[];
  const outgoing = model.edges.filter(e => e.from === node.id).map(e => nodeById.get(e.to)?.title).filter(Boolean) as string[];

  const titleLabel = ` INSPECTOR · ${node.title} (${node.badge}) `;
  const titleChars = [...titleLabel].length;
  const topFill = Math.max(1, inner - titleChars - 1);
  const topLine = ' ' + border('╭─') + wrap('1;36', truncateLine(titleLabel, inner - 1)) + border('─'.repeat(topFill) + '╮');

  const infoLines: string[] = [...node.details];
  if (incoming.length) infoLines.push(`Incoming ← ${incoming.join(', ')}`);
  if (outgoing.length) infoLines.push(`Outgoing → ${outgoing.join(', ')}`);

  const renderedBody = infoLines.slice(0, 6).map(line => {
    const clipped = truncateLine(line, inner - 2);
    return ' ' + border('│') + ' ' + padVisible(clipped, inner - 1) + border('│');
  });
  if (infoLines.length > 6) {
    const more = wrap('2', `+${infoLines.length - 6} more detail lines`);
    renderedBody.push(' ' + border('│') + ' ' + padVisible(more, inner - 1) + border('│'));
  }

  return [topLine, ...renderedBody, ' ' + border('╰' + '─'.repeat(inner) + '╯')];
}

export interface TuiFrameOptions {
  width: number;
  height?: number;
  color: boolean;
  canRefresh?: boolean;
}

export function renderTuiFrame(state: TuiState, options: TuiFrameOptions): string {
  const width = Math.max(44, Math.floor(options.width));
  const color = options.color;
  const wrap = (code: string, text: string) => (color && text ? `\x1b[${code}m${text}\x1b[0m` : text);
  const doc = activeDocument(state);

  const lines: string[] = [];

  // Environment tab bar when multiple environments are loaded
  if (state.documents.length > 1) {
    const tabs = state.documents.map((entry, idx) => {
      const label = ` ${entry.label} `;
      const tone = entry.model.bannerTone;
      if (idx === state.docIndex) {
        const activeCode = tone === 'err' ? '1;37;41' : tone === 'warn' ? '1;30;43' : '1;30;46';
        return wrap(activeCode, label);
      }
      const idleCode = tone === 'err' ? '31' : tone === 'warn' ? '33' : '2';
      return wrap(idleCode, `[${entry.label}]`);
    }).join(' ');
    lines.push(' ' + tabs);
  }

  if (doc) {
    const diagramText = renderDiagram(doc.model, {
      color,
      width,
      selectedNodeId: state.selectedNodeId,
      hideUnchanged: state.hideUnchanged,
    });
    lines.push(...diagramText.split('\n'));

    const selected = doc.model.nodes.find(n => n.id === state.selectedNodeId);
    lines.push('');
    lines.push(...renderInspector(doc.model, selected, width, color));
  } else {
    lines.push(' ' + wrap('2', 'Nothing to display.'));
  }

  const controls = [
    '←↑↓→/hjkl move',
    ...(state.documents.length > 1 ? ['[/] env'] : []),
    ...(doc?.model.kind === 'plan' ? [state.hideUnchanged ? 'u show unchanged' : 'u changes only'] : []),
    ...(options.canRefresh ? ['r refresh'] : []),
    '? help',
    'q quit',
  ].join('  ·  ');

  lines.push('');
  if (state.statusMessage) {
    lines.push(' ' + wrap('33', truncateLine(state.statusMessage, width - 2)));
  } else if (state.refreshing) {
    lines.push(' ' + wrap('36', 'Refreshing live runtime data…'));
  }
  if (state.showHelp) {
    lines.push(' ' + wrap('2', truncateLine('Keys: Arrows/hjkl/Tab select card · Highlight shows direct links · q/Esc exits cleanly', width - 2)));
  }
  lines.push(' ' + wrap('2', truncateLine(controls, width - 2)));

  if (options.height && options.height > 8 && lines.length > options.height) {
    // Keep header + bottom inspector/footer visible if terminal is very short
    const footerCount = 10;
    const topBudget = Math.max(4, options.height - footerCount - 1);
    return [
      ...lines.slice(0, topBudget),
      ' ' + wrap('2', '… (enlarge terminal to see full diagram) …'),
      ...lines.slice(-footerCount),
    ].join('\n');
  }

  return lines.join('\n');
}

export interface RunDiagramTuiOptions {
  documents: TuiDocument[];
  color?: boolean;
  hideUnchanged?: boolean;
  onRefresh?: (currentDoc: TuiDocument) => Promise<TuiDocument | undefined>;
  writeOut?: (text: string) => void;
}

export async function runDiagramTui(options: RunDiagramTuiOptions): Promise<number> {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error('Interactive TUI requires a TTY terminal.');
  }
  const write = options.writeOut ?? ((text: string) => { stdout.write(text); });
  let state = createTuiState(options.documents, { hideUnchanged: options.hideUnchanged });
  const color = options.color ?? true;

  const draw = () => {
    const frame = renderTuiFrame(state, {
      width: stdout.columns || 88,
      height: stdout.rows || 32,
      color,
      canRefresh: Boolean(options.onRefresh),
    });
    write('\x1b[2J\x1b[H' + frame);
  };

  return new Promise<number>((resolve) => {
    let closed = false;
    const previousRaw = stdin.isRaw;

    const cleanup = (code = 0) => {
      if (closed) return;
      closed = true;
      stdin.off('data', onData);
      stdout.off('resize', onResize);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      if (stdin.isTTY) stdin.setRawMode(Boolean(previousRaw));
      stdin.pause();
      write('\x1b[?25h\x1b[?1049l');
      resolve(code);
    };

    const onSignal = () => cleanup(0);
    const onResize = () => draw();

    const onData = (chunk: Buffer | string) => {
      const key = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const result = handleTuiKey(state, key);
      state = result.state;
      if (result.effect === 'quit') {
        cleanup(0);
        return;
      }
      if (result.effect === 'refresh' && options.onRefresh && !state.refreshing) {
        const current = activeDocument(state);
        if (!current) return;
        state = { ...state, refreshing: true, statusMessage: undefined };
        draw();
        void options.onRefresh(current).then((updated) => {
          if (closed) return;
          if (updated) {
            const docs = state.documents.map((d, idx) => (idx === state.docIndex ? updated : d));
            state = normalizeSelection({
              ...state,
              documents: docs,
              refreshing: false,
              statusMessage: `Refreshed at ${new Date().toLocaleTimeString()}`,
            });
          } else {
            state = { ...state, refreshing: false, statusMessage: 'Live refresh returned no updates.' };
          }
          draw();
        }).catch((err: unknown) => {
          if (closed) return;
          const message = err instanceof Error ? err.message : String(err);
          state = { ...state, refreshing: false, statusMessage: `Refresh failed: ${message}` };
          draw();
        });
        return;
      }
      draw();
    };

    write('\x1b[?1049h\x1b[?25l');
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    stdout.on('resize', onResize);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    draw();
  });
}
