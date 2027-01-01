import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { summarizeCommandStep } from './command-summary.ts';
import {
  extractDomain,
  groupMessageParts,
  isDebugFlagEnabled,
  isSafeHttpUrl,
  mapEventsToThreadLog,
  stepErrorNote,
  stepLabel,
  summarizeSteps,
  type ActivityStep,
  type AssistantLogMessage,
  type MessagePart,
  type ThreadLogMessage,
} from './activity-log.ts';
import { applyStaticI18n, setLocale, t, type I18nKey } from './i18n/index.ts';

type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

interface StreamEvent {
  seq: number;
  ts_ms: number;
  kind: string;
  title?: string;
  text: string;
}

interface JobData {
  job_id: string;
  agent_name?: string | null;
  label?: string | null;
  backend?: string;
  harness_id?: string;
  model?: string;
  reasoning_effort?: string | null;
  sandbox?: string | null;
  status: JobStatus;
  started_at_ms?: number;
  finished_at_ms?: number | null;
  elapsed_seconds?: number;
  event_count?: number;
  last_activity?: string;
  prompt?: string;
  prompt_preview?: string;
  final_output?: string | null;
  error?: string | null;
}

type ActionKind = 'wait' | 'check' | 'steer' | 'cancel' | 'batch';

interface TargetJobBrief {
  job_id: string;
  agent_name?: string | null;
  label?: string | null;
  status?: JobStatus;
  elapsed_seconds?: number;
  model?: string;
}

interface ActionRowState {
  kind: ActionKind;
  verb: string;
  pending: boolean;
  isError: boolean;
  names: string[];
  jobIds: string[];
  meta: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const POLL_MS = 1500;
const RPC_TIMEOUT_MS = 8000;

const PASSTHROUGH_SCHEMA = {
  safeParse: (data: unknown) => ({ success: true as const, data }),
  safeParseAsync: async (data: unknown) => ({ success: true as const, data }),
} as never;

const app = new App({ name: 'Worker Card', version: '1.2.0' }, {}, { autoResize: true });

const cardRoot = document.getElementById('card-root') as HTMLDivElement;
const cardEl = document.getElementById('worker-card') as HTMLDivElement;
const actionRowEl = document.getElementById('action-row') as HTMLButtonElement;
const actionIconEl = document.getElementById('action-icon') as HTMLSpanElement;
const actionVerbEl = document.getElementById('action-verb') as HTMLSpanElement;
const actionTargetEl = document.getElementById('action-target') as HTMLSpanElement;
const actionMetaEl = document.getElementById('action-meta') as HTMLSpanElement;
const statusIconEl = document.getElementById('status-icon') as HTMLSpanElement;
const titleEl = document.getElementById('card-title') as HTMLSpanElement;
const modelEl = document.getElementById('card-model') as HTMLSpanElement;
const subEl = document.getElementById('card-sub') as HTMLDivElement;
const drawerEl = document.getElementById('inline-drawer') as HTMLDivElement;
const drawerMetaEl = document.getElementById('drawer-meta') as HTMLSpanElement;
const drawerCloseBtn = document.getElementById('drawer-close-btn') as HTMLButtonElement;
const drawerStepsEl = document.getElementById('drawer-steps') as HTMLUListElement;
const drawerOutputEl = document.getElementById('drawer-output') as HTMLPreElement;
const drawerActivityEl = document.getElementById('drawer-activity') as HTMLDivElement;

titleEl.setAttribute('dir', 'auto');
subEl.setAttribute('dir', 'auto');
actionTargetEl.setAttribute('dir', 'auto');

let viewMode: 'card' | 'action' = 'card';
let actionState: ActionRowState | null = null;
let actionLookupGen = 0;
let currentJobId: string | null = null;
let currentJob: JobData | null = null;
let inputHint: { agent_name?: string; label?: string; prompt?: string; model?: string } = {};
let events: StreamEvent[] = [];
let nextSeq = 0;
let pollTimer: number | null = null;
let pollInFlight = false;
let elapsedTimer: number | null = null;
let trackingGen = 0;
let lastStatusIconState = '';
let lastReportedHeight = 0;
let inlineExpanded = false;
let latestLivePhrase = '';
const openBlocks = new Set<string>();
const openRawSteps = new Set<string>();
let lastActivityJobId: string | null = null;

const EFFORT_LABEL_KEYS: Record<string, I18nKey> = {
  low: 'settings.effort_low',
  medium: 'settings.effort_medium',
  high: 'settings.effort_high',
  xhigh: 'settings.effort_xhigh',
  max: 'settings.effort_max',
  ultra: 'settings.effort_ultra',
  persistent: 'settings.effort_persistent',
};

function formatEffortLabel(effort?: string | null): string {
  const raw = (effort || '').trim();
  if (!raw) return '';
  const key = EFFORT_LABEL_KEYS[raw.toLowerCase()];
  return key ? t(key) : raw;
}

function formatSandboxLabel(sandbox?: string | null): string {
  const raw = (sandbox || '').trim();
  if (raw === 'danger-full-access') return t('detail.full_access');
  if (raw === 'workspace-write') return t('detail.sandbox_workspace_write');
  if (raw === 'read-only') return t('detail.sandbox_read_only');
  return raw;
}

const STEER_MODE_KEYS: Record<string, I18nKey> = {
  followup: 'card.steer_followup',
  steer: 'card.steer_live',
  interrupt: 'card.steer_interrupt',
  clear_queue: 'card.steer_clear_queue',
  edit_followup: 'card.steer_edit_followup',
  remove_followup: 'card.steer_remove_followup',
};

function formatSteerModeLabel(mode?: string | null): string {
  const raw = (mode || '').trim();
  if (!raw) return '';
  const key = STEER_MODE_KEYS[raw];
  return key ? t(key) : raw;
}

function isActive(status?: JobStatus): boolean {
  return status === 'queued' || status === 'running';
}

function syncHostTheme(theme: 'light' | 'dark'): void {
  applyDocumentTheme(theme);
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

let hostLocaleRaw: string | null = null;
let configuredUiLocale: string | null = null;

function applyEffectiveLocale(force = false): void {
  const pref = configuredUiLocale?.trim();
  const source = pref && pref.toLowerCase() !== 'auto' ? pref : (hostLocaleRaw || navigator.language);
  const changed = setLocale(source);
  if (!changed && !force) return;
  document.title = t('app.card_title');
  applyStaticI18n();
  renderCard();
}

function reportSize(): void {
  const height = Math.ceil(cardRoot.getBoundingClientRect().height);
  if (height > 0 && height !== lastReportedHeight) {
    lastReportedHeight = height;
    void app.sendSizeChanged({ height }).catch(() => {
      // Ignore if host has not completed handshake yet.
    });
  }
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function formatElapsedForJob(job: JobData): string {
  if (isActive(job.status) && typeof job.started_at_ms === 'number' && job.started_at_ms > 0) {
    return formatDuration((Date.now() - job.started_at_ms) / 1000);
  }
  return formatDuration(job.elapsed_seconds ?? 0);
}

function humanizeTitle(raw: string): string {
  const cleaned = raw
    .replace(/^\[Attached Context Files[\s\S]*?\]\s*/i, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) || '';
  if (!cleaned) return t('card.worker_task');
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(cleaned)) {
    const words = cleaned.split(/[-_]+/).filter(Boolean);
    if (words.length > 0) {
      return words
        .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
        .join(' ');
    }
  }
  return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
}

function shortModelLabel(model?: string, backend?: string): string {
  const raw = (model || '').trim();
  if (!raw) return backend ? backend.toUpperCase() : '';
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  return tail.length > 22 ? `${tail.slice(0, 21)}…` : tail;
}

function createSvg(width: number, height: number, className = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  return svg;
}

function setStatusIcon(state: JobStatus | 'pending'): void {
  if (lastStatusIconState === state) return;
  lastStatusIconState = state;
  statusIconEl.dataset.state = state;
  statusIconEl.replaceChildren();

  if (state === 'queued' || state === 'running' || state === 'pending') {
    const svg = createSvg(14, 14, 'card-spinner');
    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('cx', '8');
    track.setAttribute('cy', '8');
    track.setAttribute('r', '5.5');
    track.setAttribute('stroke', 'currentColor');
    track.setAttribute('stroke-width', '1.6');
    track.setAttribute('opacity', '0.24');
    const arc = document.createElementNS(SVG_NS, 'path');
    arc.setAttribute('d', 'M8 2.5A5.5 5.5 0 0 1 13.5 8');
    arc.setAttribute('stroke', 'currentColor');
    arc.setAttribute('stroke-width', '1.7');
    arc.setAttribute('stroke-linecap', 'round');
    svg.append(track, arc);
    statusIconEl.append(svg);
    return;
  }

  if (state === 'done') {
    const svg = createSvg(15, 15);
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '6');
    circle.setAttribute('stroke', 'currentColor');
    circle.setAttribute('stroke-width', '1.4');
    const check = document.createElementNS(SVG_NS, 'path');
    check.setAttribute('d', 'M5.4 8.2l1.8 1.8 3.6-3.8');
    check.setAttribute('stroke', 'currentColor');
    check.setAttribute('stroke-width', '1.5');
    check.setAttribute('stroke-linecap', 'round');
    check.setAttribute('stroke-linejoin', 'round');
    svg.append(circle, check);
    statusIconEl.append(svg);
    return;
  }

  if (state === 'error') {
    const svg = createSvg(15, 15);
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '6');
    circle.setAttribute('stroke', 'currentColor');
    circle.setAttribute('stroke-width', '1.4');
    const x1 = document.createElementNS(SVG_NS, 'path');
    x1.setAttribute('d', 'M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4');
    x1.setAttribute('stroke', 'currentColor');
    x1.setAttribute('stroke-width', '1.5');
    x1.setAttribute('stroke-linecap', 'round');
    svg.append(circle, x1);
    statusIconEl.append(svg);
    return;
  }

  // cancelled
  const svg = createSvg(15, 15);
  const circle = document.createElementNS(SVG_NS, 'circle');
  circle.setAttribute('cx', '8');
  circle.setAttribute('cy', '8');
  circle.setAttribute('r', '6');
  circle.setAttribute('stroke', 'currentColor');
  circle.setAttribute('stroke-width', '1.4');
  const slash = document.createElementNS(SVG_NS, 'path');
  slash.setAttribute('d', 'M4.2 4.2l7.6 7.6');
  slash.setAttribute('stroke', 'currentColor');
  slash.setAttribute('stroke-width', '1.4');
  slash.setAttribute('stroke-linecap', 'round');
  svg.append(circle, slash);
  statusIconEl.append(svg);
}

function basename(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? clean : clean.slice(idx + 1);
}

function summarizeToolEvent(ev: StreamEvent, live: boolean): string | null {
  if (ev.kind !== 'tool_call') return null;
  const rawTitle = (ev.title || '').replace(/^Tool call:\s*/i, '').trim();
  const lower = rawTitle.toLowerCase();
  const text = (ev.text || '').trim();

  let parsed: Record<string, unknown> | null = null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      // Partial/clipped JSON; fall through to regex extraction.
    }
  }

  const pickStr = (keys: string[]): string => {
    if (parsed) {
      for (const k of keys) {
        const v = parsed[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    }
    for (const k of keys) {
      const m = text.match(new RegExp(`"${k}"\\s*:\\s*"([^"\\\\]{1,260})"`));
      if (m?.[1]?.trim()) return m[1].trim();
    }
    return '';
  };

  const isShell =
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'exec_command' ||
    lower === 'run_command' ||
    lower === 'command' ||
    lower === 'terminal' ||
    lower === 'powershell';

  if (isShell) {
    const cmd = pickStr(['command', 'cmd', 'commandLine', 'script']) || (text.startsWith('{') ? '' : text);
    const nativeSummary = pickStr(['toolSummary', 'toolAction', 'description', 'summary', 'title']);
    if (cmd || nativeSummary) {
      const sum = summarizeCommandStep(cmd, { nativeSummary: nativeSummary || undefined });
      if (live && sum.livePhrase) return sum.livePhrase;
      if (sum.fileName) {
        const verb =
          sum.kind === 'edit' ? t(live ? 'step.editing' : 'step.edited')
            : sum.kind === 'search' ? t(live ? 'step.searching' : 'step.searched')
              : sum.kind === 'list' ? t(live ? 'step.listing' : 'step.listed')
                : t(live ? 'step.analyzing' : 'step.analyzed');
        return `${verb} ${sum.fileName}`;
      }
      const verb =
        sum.kind === 'search' ? t(live ? 'step.searching' : 'step.searched')
          : sum.kind === 'list' ? t(live ? 'step.listing' : 'step.listed')
            : sum.kind === 'read' ? t(live ? 'step.analyzing' : 'step.analyzed')
              : t(live ? 'step.running' : 'step.ran');
      return sum.summary ? `${verb} ${sum.summary}` : verb;
    }
    return t(live ? 'step.running_command' : 'step.ran_command');
  }

  const filePath = pickStr(['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'file']);
  if (lower.includes('read') || lower.includes('view')) {
    const name = filePath ? basename(filePath) : '';
    return name ? `${t(live ? 'step.analyzing' : 'step.analyzed')} ${name}` : t(live ? 'step.analyzing_files' : 'step.analyzed_files');
  }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('replace')) {
    const name = filePath ? basename(filePath) : '';
    return name ? `${t(live ? 'step.editing' : 'step.edited')} ${name}` : t(live ? 'step.editing_files' : 'step.edited_files');
  }
  if (lower.includes('grep') || lower.includes('search') || lower.includes('find') || lower.includes('glob')) {
    const pat = pickStr(['pattern', 'query', 'glob']);
    return pat ? `${t(live ? 'step.searching' : 'step.searched')} ${pat}` : t(live ? 'step.searching_workspace' : 'step.searched_workspace');
  }
  if (lower === 'ls' || lower.includes('list')) {
    const name = filePath ? basename(filePath) : '';
    return name ? `${t(live ? 'step.listing' : 'step.listed')} ${name}` : t(live ? 'step.listing_files' : 'step.listed_files');
  }

  return rawTitle ? `${t(live ? 'step.running' : 'step.ran')} ${rawTitle}` : null;
}

function cleanFallbackActivity(raw?: string, status?: JobStatus): string {
  const text = (raw || '').trim();
  if (!text) return t('step.working');
  if (/^Thinking:/i.test(text)) return t('step.working');
  if (/^Queued:/i.test(text)) return status === 'running' ? t('step.working') : t('card.queued');
  if (/^Tool call:\s*/i.test(text)) return text.replace(/^Tool call:\s*/i, `${t('step.running')} `);
  return text.length > 90 ? `${text.slice(0, 89)}…` : text;
}

function computeLatestActivity(): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.kind === 'tool_call') {
      const s = summarizeToolEvent(ev, true);
      if (s) return s;
    }
    if (ev.kind === 'message' && ev.text.trim()) {
      const firstLine = ev.text.trim().split(/\r?\n/)[0].trim();
      if (firstLine) return firstLine.length > 84 ? `${firstLine.slice(0, 83)}…` : firstLine;
    }
  }
  return cleanFallbackActivity(currentJob?.last_activity, currentJob?.status);
}

function countToolSteps(): number {
  let count = 0;
  for (const ev of events) {
    if (ev.kind === 'tool_call') count += 1;
  }
  return count;
}

function updateSubtitleOnly(): void {
  if (!currentJob) {
    subEl.textContent = t('card.starting');
    return;
  }
  const status = currentJob.status;
  const elapsed = formatElapsedForJob(currentJob);
  if (status === 'queued') {
    subEl.textContent = t('card.queued_elapsed', { duration: elapsed });
    return;
  }
  if (status === 'running') {
    const phrase = latestLivePhrase || t('step.working');
    subEl.textContent = `${phrase} · ${elapsed}`;
    return;
  }
  if (status === 'done') {
    const steps = countToolSteps();
    const worked = t('step.worked_for', { duration: elapsed });
    if (steps > 0) {
      const stepTxt = steps === 1 ? t('step.step_singular') : t('step.steps_count', { count: steps });
      subEl.textContent = `${worked} · ${stepTxt}`;
    } else {
      subEl.textContent = worked;
    }
    return;
  }
  if (status === 'cancelled') {
    subEl.textContent = t('card.cancelled_elapsed', { duration: elapsed });
    return;
  }
  const err = (currentJob.error || currentJob.last_activity || t('card.failed')).trim().split(/\r?\n/)[0];
  subEl.textContent = err.length > 90 ? `${err.slice(0, 89)}…` : err;
}

function isCardActivityDebugEnabled(): boolean {
  let globalFlag: unknown = false;
  let search = '';
  let storageValue: string | null = null;
  try {
    globalFlag = (globalThis as { __RELAY_DECK_DEBUG__?: unknown }).__RELAY_DECK_DEBUG__;
  } catch {
    globalFlag = false;
  }
  try {
    search = window.location.search;
  } catch {
    search = '';
  }
  try {
    storageValue = window.localStorage.getItem('relay-deck-debug');
  } catch {
    storageValue = null;
  }
  return isDebugFlagEnabled({ search, storageValue, globalFlag });
}

function createActivityChevron(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('class', 'activity-chevron');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M6 3.75L10.25 8L6 12.25');
  svg.append(p);
  return svg;
}

type DrawerActivityIconKind = 'thinking' | 'web_search' | 'web_fetch' | 'tool';

function createActivityStepIcon(kind: DrawerActivityIconKind): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('class', 'activity-step-icon');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const addPath = (d: string): void => {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  };
  if (kind === 'thinking') {
    addPath('M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z');
    addPath('M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z');
    addPath('M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4');
    addPath('M17.599 6.5a3 3 0 0 0 .399-1.375');
    addPath('M6.003 5.125A3 3 0 0 0 6.401 6.5');
    addPath('M3.477 10.896a4 4 0 0 1 .585-.396');
    addPath('M19.938 10.5a4 4 0 0 1 .585.396');
    addPath('M6 18a4 4 0 0 1-1.967-.516');
    addPath('M19.967 17.484A4 4 0 0 1 18 18');
  } else if (kind === 'web_search') {
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '11');
    circle.setAttribute('cy', '11');
    circle.setAttribute('r', '8');
    svg.append(circle);
    addPath('m21 21-4.3-4.3');
  } else if (kind === 'web_fetch') {
    addPath('M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z');
    addPath('M14 2v4a2 2 0 0 0 2 2h4');
    addPath('M10 9H8');
    addPath('M16 13H8');
    addPath('M16 17H8');
  } else {
    addPath('M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z');
  }
  return svg;
}

function isBareUrlText(text: string): boolean {
  return /^https?:\/\//i.test(text.trim());
}

function trimBareUrl(rawUrl: string): { url: string; trailing: string } {
  let end = rawUrl.length;
  while (end > 0 && /[.,);:]/.test(rawUrl[end - 1])) {
    end -= 1;
  }
  return { url: rawUrl.slice(0, end), trailing: rawUrl.slice(end) };
}

function createSafeExternalLink(
  url: string,
  className: string,
  label: string,
  labelDir: 'auto' | 'ltr',
): HTMLAnchorElement | null {
  if (!isSafeHttpUrl(url)) return null;
  const link = document.createElement('a');
  link.className = className;
  link.href = url;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.setAttribute('dir', labelDir);
  link.textContent = label;
  return link;
}

function appendCardInlineFormatted(parent: HTMLElement, text: string): void {
  const tokenRegex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\r\n]*\]\(\s*<?https?:\/\/[^\s)]+>?\s*\)|https?:\/\/[^\s<>"'`]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const tok = match[0];
    lastIndex = match.index + tok.length;
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      const code = document.createElement('code');
      code.setAttribute('dir', 'ltr');
      code.textContent = tok.slice(1, -1);
      parent.append(code);
      continue;
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      const strong = document.createElement('strong');
      appendCardInlineFormatted(strong, tok.slice(2, -2));
      parent.append(strong);
      continue;
    }
    if (tok.startsWith('[')) {
      const linkMatch = tok.match(/^\[([^\]\r\n]*)\]\(\s*<?(https?:\/\/[^\s)]+?)>?\s*\)$/i);
      if (linkMatch) {
        const label = linkMatch[1] || linkMatch[2];
        const url = linkMatch[2];
        const labelIsUrl = isBareUrlText(label);
        const anchor = createSafeExternalLink(
          url,
          labelIsUrl ? 'assistant-link assistant-url' : 'assistant-link',
          label,
          labelIsUrl ? 'ltr' : 'auto',
        );
        if (anchor) {
          parent.append(anchor);
          continue;
        }
      }
      parent.append(document.createTextNode(tok));
      continue;
    }
    const { url, trailing } = trimBareUrl(tok);
    const anchor = url
      ? createSafeExternalLink(url, 'assistant-link assistant-url', url, 'ltr')
      : null;
    if (anchor) {
      parent.append(anchor);
      if (trailing) parent.append(document.createTextNode(trailing));
    } else {
      parent.append(document.createTextNode(tok));
    }
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function buildCardMarkdownTurn(text: string): HTMLElement {
  const container = document.createElement('div');
  container.className = 'assistant-turn';
  container.setAttribute('dir', 'auto');

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  const listLineRe = /^\s*(?:[-*•]|\d+[.)])\s+/;
  const orderedListRe = /^\s*\d+[.)]\s+/;
  const unorderedListRe = /^\s*[-*•]\s+/;

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*```/.test(line)) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const pre = document.createElement('pre');
      pre.className = 'assistant-code';
      pre.setAttribute('dir', 'ltr');
      pre.textContent = codeLines.join('\n');
      container.append(pre);
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const h = document.createElement(headingMatch[1].length <= 2 ? 'h3' : 'h4');
      h.setAttribute('dir', 'auto');
      appendCardInlineFormatted(h, headingMatch[2].trim());
      container.append(h);
      i += 1;
      continue;
    }

    if (listLineRe.test(line)) {
      const ordered = orderedListRe.test(line);
      const list = document.createElement(ordered ? 'ol' : 'ul');
      const matcher = ordered ? orderedListRe : unorderedListRe;
      while (i < lines.length && matcher.test(lines[i])) {
        const li = document.createElement('li');
        li.setAttribute('dir', 'auto');
        const cleaned = lines[i].replace(listLineRe, '');
        appendCardInlineFormatted(li, cleaned);
        list.append(li);
        i += 1;
      }
      container.append(list);
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !listLineRe.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement('p');
    p.setAttribute('dir', 'auto');
    appendCardInlineFormatted(p, paraLines.join('\n'));
    container.append(p);
  }

  return container;
}

function buildDrawerActivityStepRow(step: ActivityStep, debugEnabled: boolean): HTMLLIElement {
  const row = document.createElement('li');
  row.className = 'activity-step';
  row.dataset.stepType = step.type;
  row.dataset.status = step.status;
  if (step.type === 'tool') row.dataset.toolName = step.name;

  const iconKind: DrawerActivityIconKind =
    step.type === 'thinking'
      ? 'thinking'
      : step.name === 'web_search'
        ? 'web_search'
        : step.name === 'web_fetch'
          ? 'web_fetch'
          : 'tool';
  row.append(createActivityStepIcon(iconKind));

  const body = document.createElement('div');
  body.className = 'activity-step-body';

  if (step.type === 'thinking') {
    const p = document.createElement('p');
    p.className = 'activity-thinking-text';
    p.setAttribute('dir', 'auto');
    p.textContent = step.text;
    body.append(p);
  } else {
    const hasRaw = Boolean(step.rawInput || step.rawOutput);
    if (debugEnabled && hasRaw) {
      const isOpen = openRawSteps.has(step.id);
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'activity-step-toggle';
      toggle.dataset.open = String(isOpen);
      toggle.setAttribute('aria-expanded', String(isOpen));
      const label = document.createElement('span');
      label.className = 'activity-step-label';
      label.setAttribute('dir', 'auto');
      label.textContent = stepLabel(step);
      toggle.append(label, createActivityChevron());

      const raw = document.createElement('div');
      raw.className = 'activity-raw-debug';
      raw.setAttribute('dir', 'ltr');
      raw.hidden = !isOpen;
      const appendSection = (title: string, content: string | undefined): void => {
        if (!content) return;
        const section = document.createElement('div');
        section.className = 'activity-raw-section';
        const heading = document.createElement('span');
        heading.className = 'activity-raw-heading';
        heading.textContent = title;
        const pre = document.createElement('pre');
        pre.className = 'activity-raw-pre';
        pre.textContent = content;
        section.append(heading, pre);
        raw.append(section);
      };
      appendSection('Input', step.rawInput);
      appendSection('Output', step.rawOutput);

      toggle.addEventListener('click', () => {
        const nextOpen = !openRawSteps.has(step.id);
        if (nextOpen) openRawSteps.add(step.id);
        else openRawSteps.delete(step.id);
        toggle.dataset.open = String(nextOpen);
        toggle.setAttribute('aria-expanded', String(nextOpen));
        raw.hidden = !nextOpen;
        reportSize();
      });
      body.append(toggle, raw);
    } else {
      const label = document.createElement('p');
      label.className = 'activity-step-label';
      label.setAttribute('dir', 'auto');
      label.textContent = stepLabel(step);
      body.append(label);
    }

    if (step.status === 'error') {
      const note = document.createElement('p');
      note.className = 'activity-error-note';
      note.textContent = stepErrorNote(step);
      body.append(note);
    }

    if (step.results && step.results.length > 0) {
      const resultsList = document.createElement('div');
      resultsList.className = 'activity-results';
      for (const result of step.results) {
        if (!isSafeHttpUrl(result.url)) continue;
        const link = document.createElement('a');
        link.className = 'activity-result-link';
        link.href = result.url;
        link.target = '_blank';
        link.rel = 'noreferrer';
        const title = document.createElement('span');
        title.className = 'activity-result-title';
        title.setAttribute('dir', 'auto');
        title.textContent = result.title || extractDomain(result.url);
        const domain = document.createElement('span');
        domain.className = 'activity-result-domain';
        domain.setAttribute('dir', 'ltr');
        domain.textContent = extractDomain(result.url);
        link.append(title, domain);
        resultsList.append(link);
      }
      if (resultsList.childElementCount > 0) body.append(resultsList);
    }
  }

  row.append(body);
  return row;
}

function buildDrawerActivityBlockElement(
  steps: ActivityStep[],
  blockKey: string,
  debugEnabled: boolean,
): HTMLElement {
  const block = document.createElement('div');
  block.className = 'activity-block';
  let isOpen = openBlocks.has(blockKey);
  block.dataset.open = String(isOpen);

  const current = steps.find((step) => step.status === 'running');
  const headerLabelText = current ? stepLabel(current) : summarizeSteps(steps);

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'activity-trigger';
  trigger.setAttribute('aria-expanded', String(isOpen));

  const label = document.createElement('span');
  label.className = current ? 'activity-header-label is-running' : 'activity-header-label';
  label.setAttribute('dir', 'auto');
  label.textContent = headerLabelText;
  trigger.append(label, createActivityChevron());

  const timeline = document.createElement('ol');
  timeline.className = 'activity-timeline';
  timeline.setAttribute('role', 'list');
  timeline.hidden = !isOpen;
  for (const step of steps) {
    timeline.append(buildDrawerActivityStepRow(step, debugEnabled));
  }

  trigger.addEventListener('click', () => {
    isOpen = !isOpen;
    if (isOpen) openBlocks.add(blockKey);
    else openBlocks.delete(blockKey);
    block.dataset.open = String(isOpen);
    trigger.setAttribute('aria-expanded', String(isOpen));
    timeline.hidden = !isOpen;
    reportSize();
  });

  block.append(trigger, timeline);
  return block;
}

function buildDrawerAssistantMessage(
  message: AssistantLogMessage,
  keyPrefix: string,
  debugEnabled: boolean,
): HTMLElement {
  const messageEl = document.createElement('div');
  messageEl.className = 'drawer-assistant-message';
  const groups = groupMessageParts(message.parts);
  groups.forEach((group, index) => {
    if (Array.isArray(group)) {
      if (group.length === 0) return;
      messageEl.append(buildDrawerActivityBlockElement(group, `${keyPrefix}:g-${index}`, debugEnabled));
    } else {
      messageEl.append(buildCardMarkdownTurn(group.text));
    }
  });
  return messageEl;
}

function renderDrawerAfterActivityLog(entry: ThreadLogMessage, debugEnabled: boolean): HTMLElement | null {
  if (entry.role === 'user') {
    const userEl = document.createElement('div');
    userEl.className = 'drawer-user-message';
    userEl.setAttribute('dir', 'auto');
    userEl.textContent = entry.text;
    return userEl;
  }
  if (entry.role === 'error') {
    const errorEl = document.createElement('div');
    errorEl.className = 'drawer-error-note';
    errorEl.setAttribute('dir', 'auto');
    errorEl.textContent = entry.text;
    return errorEl;
  }
  if (entry.message.parts.length === 0) return null;
  return buildDrawerAssistantMessage(entry.message, entry.id, debugEnabled);
}

function renderDrawer(): void {
  if (!inlineExpanded || !currentJob) {
    drawerEl.hidden = true;
    reportSize();
    return;
  }
  drawerEl.hidden = false;
  if (currentJobId !== lastActivityJobId) {
    openBlocks.clear();
    openRawSteps.clear();
    lastActivityJobId = currentJobId;
  }
  const metaParts = [
    currentJob.backend || currentJob.harness_id || '',
    currentJob.model || '',
    formatEffortLabel(currentJob.reasoning_effort),
    formatElapsedForJob(currentJob),
  ].filter(Boolean);
  drawerMetaEl.textContent = metaParts.join(' · ');

  drawerStepsEl.hidden = true;
  drawerStepsEl.replaceChildren();
  drawerOutputEl.hidden = true;
  drawerOutputEl.textContent = '';
  drawerActivityEl.replaceChildren();

  const debugEnabled = isCardActivityDebugEnabled();
  const logMessages = mapEventsToThreadLog(events, {
    jobId: currentJob.job_id,
    isActive: isActive(currentJob.status),
    status: currentJob.status,
    fallbackFinalOutput: currentJob.final_output ?? null,
    fallbackError: currentJob.error ?? null,
  });
  if (logMessages.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'drawer-empty-note';
    empty.setAttribute('dir', 'auto');
    empty.textContent = isActive(currentJob.status) ? t('step.working') : t('card.no_steps');
    drawerActivityEl.append(empty);
  } else {
    for (const entry of logMessages) {
      const node = renderDrawerAfterActivityLog(entry, debugEnabled);
      if (node) drawerActivityEl.append(node);
    }
  }

  reportSize();
}

function actionVerbLabel(kind: ActionKind): string {
  switch (kind) {
    case 'wait':
      return 'WaitTasks';
    case 'check':
      return 'CheckTasks';
    case 'steer':
      return 'SteerTask';
    case 'cancel':
      return 'CancelTask';
    case 'batch':
      return 'StartBatch';
  }
}

function formatTargetNames(names: string[], fallbackIds: string[]): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const clean = raw.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    unique.push(clean);
  }
  if (unique.length === 0) {
    if (fallbackIds.length === 0) return t('card.all_workers');
    return fallbackIds.length <= 2
      ? fallbackIds.join(', ')
      : `${fallbackIds.slice(0, 2).join(', ')} +${fallbackIds.length - 2}`;
  }
  if (unique.length <= 3) return unique.join(', ');
  return `${unique.slice(0, 2).join(', ')} +${unique.length - 2}`;
}

function renderActionRow(): void {
  if (viewMode !== 'action' || !actionState) {
    cardRoot.dataset.mode = 'card';
    cardEl.hidden = false;
    actionRowEl.hidden = true;
    return;
  }
  cardRoot.dataset.mode = 'action';
  cardEl.hidden = true;
  drawerEl.hidden = true;
  actionRowEl.hidden = false;
  actionRowEl.dataset.error = String(actionState.isError);

  if (actionState.pending) {
    actionIconEl.hidden = false;
    actionIconEl.replaceChildren();
    const svg = createSvg(12, 12, 'card-spinner');
    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('cx', '8');
    track.setAttribute('cy', '8');
    track.setAttribute('r', '5.5');
    track.setAttribute('stroke', 'currentColor');
    track.setAttribute('stroke-width', '1.7');
    track.setAttribute('opacity', '0.24');
    const arc = document.createElementNS(SVG_NS, 'path');
    arc.setAttribute('d', 'M8 2.5A5.5 5.5 0 0 1 13.5 8');
    arc.setAttribute('stroke', 'currentColor');
    arc.setAttribute('stroke-width', '1.8');
    arc.setAttribute('stroke-linecap', 'round');
    svg.append(track, arc);
    actionIconEl.append(svg);
  } else {
    actionIconEl.hidden = true;
    actionIconEl.replaceChildren();
  }

  actionVerbEl.textContent = actionState.verb;
  const targetText = formatTargetNames(actionState.names, actionState.jobIds);
  actionTargetEl.textContent = targetText;
  actionRowEl.title = actionState.meta
    ? `${actionState.verb} · ${targetText} (${actionState.meta})`
    : `${actionState.verb} · ${targetText}`;

  if (actionState.meta) {
    actionMetaEl.hidden = false;
    actionMetaEl.textContent = `· ${actionState.meta}`;
  } else {
    actionMetaEl.hidden = true;
    actionMetaEl.textContent = '';
  }

  reportSize();
}

async function callServerToolWithTimeout(
  params: { name: string; arguments: Record<string, unknown> },
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<{
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
} | null> {
  let timer: number | null = null;
  try {
    const res = await Promise.race([
      app.callServerTool(params),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          reject(new Error(`RPC timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
    return res as {
      isError?: boolean;
      structuredContent?: unknown;
      content?: Array<{ type?: string; text?: string }>;
    };
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

function extractToolPayload<T>(
  res:
    | {
        isError?: boolean;
        structuredContent?: unknown;
        content?: Array<{ type?: string; text?: string }>;
      }
    | null
    | undefined,
): T | null {
  if (!res || res.isError) return null;
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent as T;
  }
  const textBlock = Array.isArray(res.content)
    ? res.content.find((b) => b && b.type === 'text' && typeof b.text === 'string')
    : undefined;
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text);
      if (parsed && typeof parsed === 'object') return parsed as T;
    } catch {
      // Non-JSON text payload.
    }
  }
  return null;
}

async function resolveActionNamesFromServer(jobIds: string[], gen: number): Promise<void> {
  if (jobIds.length === 0) return;
  const resolved: string[] = [];
  for (const id of jobIds.slice(0, 6)) {
    if (gen !== actionLookupGen || viewMode !== 'action' || !actionState) return;
    try {
      const res = await callServerToolWithTimeout({
        name: 'app_get_job',
        arguments: { job_id: id, since_seq: 999999 },
      });
      const sc = extractToolPayload<{ job?: JobData }>(res);
      const name = sc?.job?.agent_name || sc?.job?.label || id;
      resolved.push(name);
    } catch {
      resolved.push(id);
    }
  }
  if (gen !== actionLookupGen || viewMode !== 'action' || !actionState) return;
  if (resolved.length > 0 && actionState.names.length === 0) {
    actionState = { ...actionState, names: resolved };
    renderActionRow();
  }
}

function renderCard(): void {
  if (viewMode === 'action') {
    renderActionRow();
    return;
  }
  cardRoot.dataset.mode = 'card';
  cardEl.hidden = false;
  actionRowEl.hidden = true;
  const job = currentJob;
  const status: JobStatus | 'pending' = job?.status ?? 'pending';
  const running = job ? isActive(job.status) : true;

  cardEl.dataset.status = status;
  cardEl.dataset.running = String(running);
  setStatusIcon(status);

  const rawTitle =
    job?.agent_name ||
    inputHint.agent_name ||
    job?.label ||
    inputHint.label ||
    job?.prompt_preview ||
    job?.prompt ||
    inputHint.prompt ||
    t('card.worker_task');
  const title = job?.agent_name || inputHint.agent_name ? rawTitle : humanizeTitle(rawTitle);
  titleEl.textContent = title;
  titleEl.title = title;

  const baseModel = shortModelLabel(job?.model || inputHint.model, job?.backend || job?.harness_id);
  const sbLabel = formatSandboxLabel(job?.sandbox);
  const modelText = [baseModel, sbLabel].filter(Boolean).join(' · ');
  modelEl.textContent = modelText;
  modelEl.hidden = !modelText;

  latestLivePhrase = computeLatestActivity();
  updateSubtitleOnly();

  if (inlineExpanded) {
    renderDrawer();
  } else {
    drawerEl.hidden = true;
    reportSize();
  }
}

function stopPolling(): void {
  trackingGen += 1;
  pollInFlight = false;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (elapsedTimer !== null) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function scheduleNextPoll(gen: number): void {
  if (gen !== trackingGen || !currentJobId) return;
  if (currentJob && !isActive(currentJob.status)) {
    stopPolling();
    return;
  }
  if (document.hidden) return;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    void pollJobOnce(gen);
  }, POLL_MS);
}

function ensureElapsedTicker(): void {
  if (elapsedTimer !== null) return;
  elapsedTimer = window.setInterval(() => {
    if (!currentJob || !isActive(currentJob.status)) {
      if (elapsedTimer !== null) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
      return;
    }
    updateSubtitleOnly();
  }, 1000);
}

async function pollJobOnce(gen: number): Promise<void> {
  const jobId = currentJobId;
  if (!jobId || gen !== trackingGen) return;
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await callServerToolWithTimeout({
      name: 'app_get_job',
      arguments: { job_id: jobId, since_seq: nextSeq },
    });
    if (gen !== trackingGen || currentJobId !== jobId) return;
    const sc = extractToolPayload<{
      job?: JobData;
      events?: StreamEvent[];
      next_seq?: number;
      ui_locale?: string | null;
    }>(res);
    if (sc && 'ui_locale' in sc) {
      const nextUiLocale = typeof sc.ui_locale === 'string' && sc.ui_locale.trim() ? sc.ui_locale.trim() : null;
      if (nextUiLocale !== configuredUiLocale) {
        configuredUiLocale = nextUiLocale;
        applyEffectiveLocale();
      }
    }
    if (sc?.job) {
      currentJob = sc.job;
    }
    if (Array.isArray(sc?.events) && sc.events.length > 0) {
      const seenSeqs = new Set(events.map((e) => e.seq));
      for (const ev of sc.events) {
        if (!seenSeqs.has(ev.seq)) {
          seenSeqs.add(ev.seq);
          events.push(ev);
        }
      }
      if (events.length > 400) events = events.slice(-400);
    }
    if (typeof sc?.next_seq === 'number' && sc.next_seq >= nextSeq) {
      nextSeq = sc.next_seq;
    }
    if (sc?.job || (Array.isArray(sc?.events) && sc.events.length > 0)) {
      renderCard();
    }
  } catch {
    if (gen !== trackingGen || currentJobId !== jobId) return;
    // Keep last known state on transient poll/timeout error and retry next tick.
  } finally {
    if (gen === trackingGen) {
      pollInFlight = false;
      scheduleNextPoll(gen);
    }
  }
}

function resumePollingIfActive(): void {
  if (document.hidden) return;
  if (viewMode !== 'card' || !currentJobId) return;
  if (currentJob && !isActive(currentJob.status)) return;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  void pollJobOnce(trackingGen);
}

document.addEventListener('visibilitychange', resumePollingIfActive);
window.addEventListener('focus', resumePollingIfActive);

function startTrackingJob(jobId: string, initialJob?: JobData): void {
  const isNewJob = currentJobId !== jobId;
  trackingGen += 1;
  pollInFlight = false;
  const gen = trackingGen;
  currentJobId = jobId;
  if (isNewJob) {
    events = [];
    nextSeq = 0;
    openBlocks.clear();
    openRawSteps.clear();
    lastActivityJobId = null;
  }
  if (initialJob) {
    currentJob = initialJob;
  }
  renderCard();

  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!currentJob || isActive(currentJob.status)) {
    ensureElapsedTicker();
  }
  void pollJobOnce(gen);
}

async function openInMonitorOrExpand(): Promise<void> {
  if (!currentJobId) return;
  try {
    await callServerToolWithTimeout(
      {
        name: 'app_select_job',
        arguments: { job_id: currentJobId },
      },
      3000,
    );
  } catch {
    // Best effort; still try to open monitor.
  }

  try {
    const result = (await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'mcpAppView', toolName: 'OpenMonitor' },
      } as never,
      PASSTHROUGH_SCHEMA,
    )) as { isError?: boolean } | undefined;
    if (!result?.isError) {
      return;
    }
  } catch {
    // Host does not support toggle-aux-pane mcpAppView; fall back to inline drawer.
  }

  inlineExpanded = !inlineExpanded;
  renderDrawer();
}

cardEl.addEventListener('click', () => {
  void openInMonitorOrExpand();
});

cardEl.addEventListener('keydown', (e) => {
  if (e.target !== cardEl) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    void openInMonitorOrExpand();
  }
});

actionRowEl.addEventListener('click', () => {
  const focusId = actionState?.jobIds[0] || currentJobId;
  if (focusId) currentJobId = focusId;
  void openInMonitorOrExpand();
});

drawerCloseBtn.addEventListener('click', () => {
  inlineExpanded = false;
  renderDrawer();
});

app.ontoolinput = ({ arguments: args }) => {
  if (!args || typeof args !== 'object') return;
  const rec = args as Record<string, unknown>;
  const hasJobIds = Array.isArray(rec.job_ids);
  const hasJobId = typeof rec.job_id === 'string' && rec.job_id.trim().length > 0;
  const hasPrompt = typeof rec.prompt === 'string' && rec.prompt.trim().length > 0;

  // Detect StartBatch input before result arrives so batch calls render cleanly.
  if (Array.isArray(rec.tasks)) {
    const taskNames = (rec.tasks as unknown[])
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return '';
        const item = entry as Record<string, unknown>;
        if (typeof item.agent_name === 'string' && item.agent_name.trim()) return item.agent_name.trim();
        if (typeof item.label === 'string' && item.label.trim()) return item.label.trim();
        if (typeof item.prompt === 'string' && item.prompt.trim()) {
          const line = item.prompt.trim().split(/\r?\n/)[0];
          return line.length > 36 ? `${line.slice(0, 35)}…` : line;
        }
        return '';
      })
      .filter(Boolean);
    viewMode = 'action';
    currentJobId = null;
    actionLookupGen += 1;
    actionState = {
      kind: 'batch',
      verb: actionVerbLabel('batch'),
      pending: true,
      isError: false,
      names: taskNames,
      jobIds: [],
      meta: `${rec.tasks.length}`,
    };
    renderActionRow();
    return;
  }

  // Detect lifecycle action tools (WaitTasks / CheckTasks / SteerTask / CancelTask)
  // before the tool result arrives so live waiting already shows the subagent name!
  const isClearQueueInput = hasJobId && rec.mode === 'clear_queue';
  const isSteerInput = (hasJobId && hasPrompt) || isClearQueueInput;
  const isWaitInput = hasJobIds && !hasPrompt && ('mode' in rec || 'timeout_seconds' in rec);
  const isCancelInput =
    !hasPrompt &&
    !isClearQueueInput &&
    (('reason' in rec && (hasJobId || hasJobIds)) || (hasJobId && !hasJobIds && !('mode' in rec)));
  const isCheckInput =
    !hasPrompt &&
    !isSteerInput &&
    !isWaitInput &&
    !isCancelInput &&
    (hasJobIds || 'tail_events' in rec || Object.keys(rec).length === 0);

  if (isSteerInput || isWaitInput || isCancelInput || isCheckInput) {
    const kind: ActionKind = isSteerInput
      ? 'steer'
      : isWaitInput
        ? 'wait'
        : isCancelInput
          ? 'cancel'
          : 'check';
    const ids: string[] = [];
    if (hasJobId) ids.push((rec.job_id as string).trim());
    if (hasJobIds) {
      for (const entry of rec.job_ids as unknown[]) {
        if (typeof entry === 'string' && entry.trim()) ids.push(entry.trim());
      }
    }
    viewMode = 'action';
    currentJobId = ids[0] ?? null;
    actionLookupGen += 1;
    const gen = actionLookupGen;
    actionState = {
      kind,
      verb: actionVerbLabel(kind),
      pending: true,
      isError: false,
      names: [],
      jobIds: ids,
      meta: isSteerInput && typeof rec.mode === 'string' ? formatSteerModeLabel(rec.mode) : '',
    };
    renderActionRow();
    if (ids.length > 0) {
      void resolveActionNamesFromServer(ids, gen);
    }
    return;
  }

  viewMode = 'card';
  inputHint = {
    agent_name: typeof rec.agent_name === 'string' ? rec.agent_name : undefined,
    label: typeof rec.label === 'string' ? rec.label : undefined,
    prompt: typeof rec.prompt === 'string' ? rec.prompt : undefined,
    model: typeof rec.model === 'string' ? rec.model : undefined,
  };
  renderCard();
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent as
    | {
        action?: ActionKind;
        agent_names?: string[];
        target_jobs?: TargetJobBrief[];
        mode?: string;
        timed_out?: boolean;
        active_ids?: string[];
        cancelled_count?: number;
        started_count?: number;
        failed_count?: number;
        jobs?: JobData[];
        failed?: Array<{ index?: number; label?: string | null; error?: string }>;
        job?: JobData;
        job_id?: string;
        job_ids?: string[];
      }
    | undefined;

  if (typeof sc?.started_count === 'number' || (Array.isArray(sc?.jobs) && Array.isArray(sc?.job_ids))) {
    stopPolling();
    viewMode = 'action';
    actionLookupGen += 1;
    const batchJobs = Array.isArray(sc?.jobs) ? sc.jobs : [];
    const batchFailed = Array.isArray(sc?.failed) ? sc.failed : [];
    const ids = Array.isArray(sc?.job_ids)
      ? sc.job_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : batchJobs.map((j) => j.job_id).filter(Boolean);
    const names = batchJobs.length > 0
      ? batchJobs.map((j) => j.agent_name || j.label || j.job_id)
      : batchFailed.map((f) => f.label || `#${(f.index ?? 0) + 1}`);
    const started = typeof sc?.started_count === 'number' ? sc.started_count : ids.length;
    const failed = typeof sc?.failed_count === 'number' ? sc.failed_count : batchFailed.length;
    const isErr = result?.isError === true || (started === 0 && failed > 0);
    let meta = '';
    if (started > 0 && failed > 0) {
      meta = `${started} ok · ${failed} ${t('card.failed').toLowerCase()}`;
    } else if (started > 0) {
      meta = `${started}`;
    } else if (batchFailed[0]?.error) {
      meta = batchFailed[0].error.slice(0, 80);
    } else if (failed > 0) {
      meta = `${failed} ${t('card.failed').toLowerCase()}`;
    }
    currentJobId = ids[0] ?? null;
    actionState = {
      kind: 'batch',
      verb: actionVerbLabel('batch'),
      pending: false,
      isError: isErr,
      names,
      jobIds: ids,
      meta,
    };
    renderActionRow();
    return;
  }

  if (sc?.action && ['wait', 'check', 'steer', 'cancel'].includes(sc.action)) {
    stopPolling();
    viewMode = 'action';
    actionLookupGen += 1;
    const targetJobs = Array.isArray(sc.target_jobs) ? sc.target_jobs : [];
    const ids = targetJobs.length > 0
      ? targetJobs.map((entry) => entry.job_id)
      : Array.isArray(sc.job_ids)
        ? sc.job_ids
        : sc.job_id
          ? [sc.job_id]
          : actionState?.jobIds ?? [];
    const names = Array.isArray(sc.agent_names) && sc.agent_names.length > 0
      ? sc.agent_names
      : targetJobs.map((entry) => entry.agent_name || entry.label || entry.job_id);

    let meta = '';
    if (sc.action === 'wait') {
      if (sc.timed_out) {
        const runningCount = Array.isArray(sc.active_ids) ? sc.active_ids.length : 0;
        meta = runningCount > 0 ? t('card.still_running') : t('card.timed_out');
      } else if (targetJobs.length === 1 && typeof targetJobs[0].elapsed_seconds === 'number') {
        meta = formatDuration(targetJobs[0].elapsed_seconds);
      }
    } else if (sc.action === 'steer' && typeof sc.mode === 'string') {
      meta = formatSteerModeLabel(sc.mode);
    } else if (sc.action === 'cancel' && typeof sc.cancelled_count === 'number') {
      meta = sc.cancelled_count > 0 ? t('card.cancelled') : t('card.already_finished');
    }

    currentJobId = ids[0] ?? null;
    actionState = {
      kind: sc.action,
      verb: actionVerbLabel(sc.action),
      pending: false,
      isError: result?.isError === true,
      names,
      jobIds: ids,
      meta,
    };
    renderActionRow();
    return;
  }

  // Handle text-only error results (e.g. validation or steering failures) so
  // pending action rows or cards never stay stuck spinning forever (Opus L9).
  if (result?.isError === true && !sc?.job_id && !sc?.job?.job_id) {
    stopPolling();
    const errBlock = Array.isArray(result?.content)
      ? result.content.find((c) => c && typeof c === 'object' && 'text' in c)
      : null;
    const errText = errBlock && typeof errBlock.text === 'string' ? errBlock.text.trim() : t('card.tool_failed');
    if (viewMode === 'action' && actionState) {
      actionState = {
        ...actionState,
        pending: false,
        isError: true,
        meta: errText.slice(0, 80),
      };
      renderActionRow();
      return;
    }
    viewMode = 'card';
    currentJob = {
      job_id: currentJobId || 'error',
      label: inputHint.label || t('card.worker_error'),
      agent_name: inputHint.agent_name || null,
      backend: 'worker',
      model: inputHint.model || '',
      status: 'error',
      started_at_ms: Date.now(),
      finished_at_ms: Date.now(),
      elapsed_seconds: 0,
      event_count: 0,
      last_activity: errText,
      error: errText,
    };
    renderCard();
    return;
  }

  viewMode = 'card';
  const jobId = sc?.job_id || sc?.job?.job_id;
  if (typeof jobId === 'string' && jobId) {
    startTrackingJob(jobId, sc?.job);
    return;
  }
  // Fallback: extract job_id from text block if structuredContent was omitted
  const textBlock = Array.isArray(result?.content)
    ? result.content.find((c) => c && typeof c === 'object' && 'text' in c)
    : null;
  const rawText = textBlock && typeof textBlock.text === 'string' ? textBlock.text : '';
  const match = rawText.match(/\b(?:Started job|job_id[:\s"]+)"?([a-f0-9]{8,24})/i);
  if (match?.[1]) {
    startTrackingJob(match[1]);
  }
};

app.ontoolcancelled = () => {
  if (viewMode === 'action' && actionState) {
    stopPolling();
    actionState = { ...actionState, pending: false };
    renderActionRow();
    return;
  }
  // When the host cancels a synchronous tool call due to client timeout, the
  // server detaches the worker rather than killing it. Re-fetch live status
  // instead of prematurely marking the card cancelled (Opus M6).
  if (currentJobId && (!currentJob || isActive(currentJob.status))) {
    void pollOnce();
    return;
  }
  stopPolling();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) syncHostTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.locale) {
    hostLocaleRaw = ctx.locale;
    applyEffectiveLocale();
  }
};

window.addEventListener('languagechange', () => {
  if (!hostLocaleRaw) applyEffectiveLocale();
});

const ro = new ResizeObserver(() => reportSize());
ro.observe(cardRoot);

async function syncLocaleFromConfig(): Promise<void> {
  try {
    const res = await callServerToolWithTimeout({ name: 'app_get_config', arguments: {} }, 3000);
    const sc = extractToolPayload<{ config?: { uiLocale?: string } }>(res);
    const loc = typeof sc?.config?.uiLocale === 'string' && sc.config.uiLocale.trim() ? sc.config.uiLocale.trim() : null;
    if (loc !== configuredUiLocale) {
      configuredUiLocale = loc;
      applyEffectiveLocale();
    }
  } catch {
    // Best-effort; fall back to host locale.
  }
}

async function init(): Promise<void> {
  applyEffectiveLocale(true);
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) syncHostTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.locale) hostLocaleRaw = ctx.locale;
  applyEffectiveLocale(true);
  void syncLocaleFromConfig();
}

void init();
