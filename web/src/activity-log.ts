export type ActivityStatus = 'running' | 'done' | 'error';

export interface SearchResult {
  title: string;
  url: string;
}

export interface ToolPartInput {
  query?: string;
  url?: string;
  [key: string]: unknown;
}

export type MessagePart =
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'thinking'; text: string; status: ActivityStatus }
  | {
      id: string;
      type: 'tool';
      name: string;
      status: ActivityStatus;
      input: ToolPartInput;
      results?: SearchResult[];
      rawInput?: string;
      rawOutput?: string;
    };

export type ActivityStep = Exclude<MessagePart, { type: 'text' }>;
export type MessageGroup = Extract<MessagePart, { type: 'text' }> | ActivityStep[];

export interface AssistantLogMessage {
  role: 'assistant';
  parts: MessagePart[];
}

export type ThreadLogMessage =
  | { role: 'user'; id: string; text: string; seq?: number; rawLine?: number; tsMs: number }
  | { role: 'assistant'; id: string; message: AssistantLogMessage; startMs: number; endMs: number }
  | { role: 'error'; id: string; text: string; seq?: number; rawLine?: number };

export interface ActivityStreamEvent {
  seq: number;
  ts_ms: number;
  kind: string;
  title?: string;
  text?: string;
  raw_line?: number;
}

export interface MapEventsToThreadLogOptions {
  jobId: string;
  isActive: boolean;
  status?: string;
  fallbackFinalOutput?: string | null;
  fallbackError?: string | null;
  stripContextHeader?: (s: string) => string;
}

const TOOL_NAME_ALIASES: Record<string, string> = {
  web_search: 'web_search',
  websearch: 'web_search',
  search_web: 'web_search',
  internet_search: 'web_search',
  google_search: 'web_search',
  web_fetch: 'web_fetch',
  webfetch: 'web_fetch',
  fetch_url: 'web_fetch',
  open_url: 'web_fetch',
  web_open: 'web_fetch',
  browse_url: 'web_fetch',
};

const MAX_SEARCH_RESULTS = 20;
const DELTA_TITLE_RE = /delta|chunk|append/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractDomain(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeToolName(rawTitle: string): string {
  const cleaned = (rawTitle || '')
    .replace(/^\s*Tool\s+(?:call|result|error)\s*:\s*/i, '')
    .trim()
    .toLowerCase();
  return TOOL_NAME_ALIASES[cleaned] || cleaned;
}

export function parseToolInput(rawText: string): ToolPartInput {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {};
  }
  if (isRecord(parsed)) return parsed as ToolPartInput;
  if (typeof parsed === 'string') {
    const inner = parsed.trim();
    if (!inner) return {};
    if (inner.startsWith('{')) {
      try {
        const nested: unknown = JSON.parse(inner);
        if (isRecord(nested)) return nested as ToolPartInput;
      } catch {
        return {};
      }
    }
    if (isSafeHttpUrl(inner)) return { url: inner };
    return { query: inner };
  }
  return {};
}

export function parseSearchResults(rawOutput: string): SearchResult[] | undefined {
  const raw = rawOutput || '';
  if (!raw.trim()) return undefined;

  const results: SearchResult[] = [];
  const seen = new Set<string>();

  const addResult = (rawTitle: unknown, rawUrl: unknown): void => {
    if (results.length >= MAX_SEARCH_RESULTS) return;
    if (typeof rawUrl !== 'string') return;
    const url = rawUrl.trim();
    if (!url || !isSafeHttpUrl(url)) return;
    if (seen.has(url)) return;
    seen.add(url);
    const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : extractDomain(url);
    results.push({ title, url });
  };

  const collectArray = (entries: unknown[]): void => {
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      addResult(entry.title, entry.url);
    }
  };

  const collectContainer = (value: unknown): void => {
    if (Array.isArray(value)) {
      collectArray(value);
      return;
    }
    if (!isRecord(value)) return;
    for (const key of ['results', 'items', 'data']) {
      const container = value[key];
      if (Array.isArray(container)) {
        collectArray(container);
      } else if (isRecord(container)) {
        for (const nestedKey of ['results', 'items', 'data']) {
          const nested = container[nestedKey];
          if (Array.isArray(nested)) collectArray(nested);
        }
      }
    }
  };

  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const fencedBody = fenced?.[1];
  const jsonCandidate = fencedBody ? fencedBody.trim() : trimmed;
  if (jsonCandidate.startsWith('{') || jsonCandidate.startsWith('[')) {
    try {
      collectContainer(JSON.parse(jsonCandidate));
    } catch {
      // Not valid JSON; fall through to markdown link extraction.
    }
  }

  const markdownLinkRe = /\[([^\]\r\n]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = markdownLinkRe.exec(raw)) !== null) {
    addResult(match[1], match[2]);
    if (results.length >= MAX_SEARCH_RESULTS) break;
  }

  return results.length > 0 ? results : undefined;
}

export function stepLabel(step: ActivityStep): string {
  if (step.type === 'thinking') return 'Thinking';
  if (step.name === 'web_search') {
    const query = typeof step.input.query === 'string' ? step.input.query : '';
    return `Searching “${query}”`;
  }
  if (step.name === 'web_fetch') {
    const url = typeof step.input.url === 'string' ? step.input.url : '';
    return `Reading ${extractDomain(url)}`;
  }
  return `Using ${step.name}`;
}

export function stepErrorNote(step: Extract<ActivityStep, { type: 'tool' }>): string {
  return step.name === 'web_fetch' ? 'Couldn’t open this page' : 'This step failed';
}

export function summarizeSteps(steps: ActivityStep[]): string {
  let searches = 0;
  let pages = 0;
  for (const step of steps) {
    if (step.type !== 'tool' || step.status !== 'done') continue;
    if (step.name === 'web_search') searches += 1;
    else if (step.name === 'web_fetch') pages += 1;
  }
  const parts: string[] = [];
  if (searches > 0) parts.push(`ran ${searches} ${searches === 1 ? 'search' : 'searches'}`);
  if (pages > 0) parts.push(`read ${pages} ${pages === 1 ? 'page' : 'pages'}`);
  if (parts.length > 0) {
    const joined = parts.join(', ');
    return joined.charAt(0).toUpperCase() + joined.slice(1);
  }
  return steps.some((step) => step.type === 'tool') ? 'Used tools' : 'Thought it through';
}

export function groupMessageParts(parts: MessagePart[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  let activitySteps: ActivityStep[] = [];
  const flushActivity = (): void => {
    if (activitySteps.length > 0) {
      groups.push(activitySteps);
      activitySteps = [];
    }
  };
  for (const part of parts) {
    if (part.type === 'text') {
      flushActivity();
      groups.push(part);
    } else {
      activitySteps.push(part);
    }
  }
  flushActivity();
  return groups;
}

export function isDebugFlagEnabled(
  params: { search?: string; storageValue?: string | null; globalFlag?: unknown } = {},
): boolean {
  if (params.globalFlag === true) return true;
  if (params.storageValue === '1' || params.storageValue === 'true') return true;
  const search = params.search || '';
  if (search) {
    try {
      const query = search.startsWith('?') ? search.slice(1) : search;
      const value = new URLSearchParams(query).get('debug');
      if (value === '1' || value === 'true') return true;
    } catch {
      // Ignore malformed URL query strings.
    }
  }
  return false;
}

function hasNonZeroExit(title: string): boolean {
  const patterns = [
    /\(exit\s+(-?\d+)\)/i,
    /\bexited\s+with(?:\s+code)?\s+(-?\d+)\b/i,
    /\bexit(?:\s+code|\s+status)?\s*[:=]?\s*(-?\d+)\b/i,
  ];
  for (const pattern of patterns) {
    const match = title.match(pattern);
    if (match) return Number(match[1]) !== 0;
  }
  return false;
}

function isSearchLikeToolName(name: string): boolean {
  if (!name) return false;
  if (name === 'web_search') return true;
  if (/web_?search|search_web|internet_search|google_search/i.test(name)) return true;
  return /(?:^|[_\-\s])search(?:$|[_\-\s])/i.test(name);
}

function finalizeRunningThinkingInCurrent(parts: MessagePart[]): void {
  for (const part of parts) {
    if (part.type === 'thinking' && part.status === 'running') {
      part.status = 'done';
    }
  }
}

function finalizeAssistantRunningParts(
  assistant: AssistantLogMessage,
  errorForTools: boolean,
): void {
  for (const part of assistant.parts) {
    if (part.type === 'text' || part.status !== 'running') continue;
    if (part.type === 'thinking') {
      part.status = 'done';
    } else {
      part.status = errorForTools ? 'error' : 'done';
    }
  }
}

export function mapEventsToThreadLog(
  events: ActivityStreamEvent[],
  options: MapEventsToThreadLogOptions,
): ThreadLogMessage[] {
  const { jobId, isActive, status, fallbackFinalOutput, fallbackError, stripContextHeader } = options;
  const messages: ThreadLogMessage[] = [];

  let currentAssistant: AssistantLogMessage | null = null;
  let currentAssistantId = '';
  let currentStartMs = 0;
  let currentEndMs = 0;
  let lastSeenTs = 0;

  const ensureAssistant = (seq: number, tsMs: number): AssistantLogMessage => {
    if (!currentAssistant) {
      currentAssistant = { role: 'assistant', parts: [] };
      currentAssistantId = `${jobId}:a-${seq}`;
      currentStartMs = tsMs;
      currentEndMs = tsMs;
    }
    return currentAssistant;
  };

  const extendCurrentTime = (tsMs: number): void => {
    if (typeof tsMs !== 'number' || !Number.isFinite(tsMs)) return;
    if (tsMs > currentEndMs) currentEndMs = tsMs;
  };

  const pushPart = (seq: number, tsMs: number, part: MessagePart): void => {
    const assistant = ensureAssistant(seq, tsMs);
    assistant.parts.push(part);
    extendCurrentTime(tsMs);
  };

  const flushAssistant = (): void => {
    if (!currentAssistant || currentAssistant.parts.length === 0) {
      currentAssistant = null;
      currentAssistantId = '';
      currentStartMs = 0;
      currentEndMs = 0;
      return;
    }
    messages.push({
      role: 'assistant',
      id: currentAssistantId,
      message: currentAssistant,
      startMs: currentStartMs,
      endMs: currentEndMs,
    });
    currentAssistant = null;
    currentAssistantId = '';
    currentStartMs = 0;
    currentEndMs = 0;
  };

  for (const ev of events) {
    const evTs = typeof ev.ts_ms === 'number' && Number.isFinite(ev.ts_ms) ? ev.ts_ms : 0;
    if (evTs > lastSeenTs) lastSeenTs = evTs;

    if (ev.kind === 'status' && ev.title === 'User prompt') {
      const raw = ev.text || '';
      const stripped = stripContextHeader ? stripContextHeader(raw) : raw;
      const text = stripped.trim();
      if (!text) continue;
      flushAssistant();
      const userMsg: Extract<ThreadLogMessage, { role: 'user' }> = {
        role: 'user',
        id: `${jobId}:u-${ev.seq}`,
        text,
        seq: ev.seq,
        tsMs: evTs,
      };
      if (typeof ev.raw_line === 'number') userMsg.rawLine = ev.raw_line;
      messages.push(userMsg);
      continue;
    }

    if (ev.kind === 'thinking') {
      const rawText = ev.text || '';
      if (!rawText.trim()) continue;
      const prev = currentAssistant?.parts.at(-1);
      if (
        prev &&
        prev.type === 'thinking' &&
        DELTA_TITLE_RE.test(ev.title || '') &&
        (prev.status === 'running' || !isActive)
      ) {
        prev.text += rawText;
        extendCurrentTime(evTs);
        continue;
      }
      if (currentAssistant) finalizeRunningThinkingInCurrent(currentAssistant.parts);
      const thinkingPart: MessagePart = {
        id: `${jobId}:p-${ev.seq}`,
        type: 'thinking',
        text: rawText.replace(/\r\n?/g, '\n').trim(),
        status: isActive ? 'running' : 'done',
      };
      pushPart(ev.seq, evTs, thinkingPart);
      continue;
    }

    if (ev.kind === 'tool_call') {
      if (currentAssistant) finalizeRunningThinkingInCurrent(currentAssistant.parts);
      const rawInput = (ev.text || '').trim();
      const toolPart: Extract<ActivityStep, { type: 'tool' }> = {
        id: `${jobId}:p-${ev.seq}`,
        type: 'tool',
        name: normalizeToolName(ev.title || ''),
        status: 'running',
        input: parseToolInput(ev.text || ''),
      };
      if (rawInput) toolPart.rawInput = rawInput;
      pushPart(ev.seq, evTs, toolPart);
      continue;
    }

    if (ev.kind === 'tool_result') {
      const title = ev.title || '';
      const out = (ev.text || '').trim();
      const isErr = /^tool error/i.test(title) || /\berror\b/i.test(title) || hasNonZeroExit(title);
      const resultToolName = normalizeToolName(title);

      let matched: Extract<ActivityStep, { type: 'tool' }> | undefined;
      if (currentAssistant) {
        for (const part of currentAssistant.parts) {
          if (
            part.type === 'tool' &&
            part.status === 'running' &&
            part.name === resultToolName
          ) {
            matched = part;
            break;
          }
        }
        if (!matched) {
          for (const part of currentAssistant.parts) {
            if (
              part.type === 'tool' &&
              part.status === 'running' &&
              part.rawOutput === undefined
            ) {
              matched = part;
              break;
            }
          }
        }
      }

      if (matched) {
        matched.status = isErr ? 'error' : 'done';
        if (out) matched.rawOutput = out;
        else delete matched.rawOutput;
        if (matched.name === 'web_search' || isSearchLikeToolName(matched.name)) {
          const parsedResults = parseSearchResults(out);
          if (parsedResults && parsedResults.length > 0) matched.results = parsedResults;
        }
        extendCurrentTime(evTs);
        continue;
      }

      if (!out && !title.trim()) continue;
      const standalone: Extract<ActivityStep, { type: 'tool' }> = {
        id: `${jobId}:p-${ev.seq}`,
        type: 'tool',
        name: resultToolName,
        status: isErr ? 'error' : 'done',
        input: {},
      };
      if (out) standalone.rawOutput = out;
      if (standalone.name === 'web_search' || isSearchLikeToolName(standalone.name)) {
        const parsedResults = parseSearchResults(out);
        if (parsedResults && parsedResults.length > 0) standalone.results = parsedResults;
      }
      pushPart(ev.seq, evTs, standalone);
      continue;
    }

    if (ev.kind === 'message') {
      if (currentAssistant) finalizeRunningThinkingInCurrent(currentAssistant.parts);
      const rawText = ev.text || '';
      if (!rawText.trim()) continue;
      const prev = currentAssistant?.parts.at(-1);
      if (prev && prev.type === 'text' && DELTA_TITLE_RE.test(ev.title || '')) {
        prev.text += rawText;
        extendCurrentTime(evTs);
        continue;
      }
      const textPart: MessagePart = {
        id: `${jobId}:p-${ev.seq}`,
        type: 'text',
        text: rawText.trim(),
      };
      pushPart(ev.seq, evTs, textPart);
      continue;
    }

    if (ev.kind === 'error') {
      flushAssistant();
      const errorMsg: Extract<ThreadLogMessage, { role: 'error' }> = {
        role: 'error',
        id: `${jobId}:e-${ev.seq}`,
        text: (ev.text || ev.title || '').trim(),
        seq: ev.seq,
      };
      if (typeof ev.raw_line === 'number') errorMsg.rawLine = ev.raw_line;
      messages.push(errorMsg);
      continue;
    }

    // Routine stderr and status chatter are intentionally omitted from the quiet activity log.
    if (ev.kind === 'stderr') continue;
  }

  flushAssistant();

  if (!isActive) {
    const errorForTools = status === 'error' || status === 'cancelled';
    for (const msg of messages) {
      if (msg.role !== 'assistant') continue;
      finalizeAssistantRunningParts(msg.message, errorForTools);
    }
  }

  if (!isActive && typeof fallbackFinalOutput === 'string' && fallbackFinalOutput.trim()) {
    const fallbackText = fallbackFinalOutput.trim();
    const last = messages[messages.length - 1];
    const lastAssistant = last && last.role === 'assistant' ? last : null;
    const lastPart = lastAssistant
      ? lastAssistant.message.parts[lastAssistant.message.parts.length - 1]
      : undefined;
    const endsWithText = lastPart?.type === 'text';
    const hasFinalText = Boolean(
      lastAssistant &&
        lastAssistant.message.parts.some(
          (part) => part.type === 'text' && part.text.trim() === fallbackText,
        ),
    );
    if (!endsWithText && !hasFinalText) {
      if (lastAssistant) {
        lastAssistant.message.parts.push({
          id: `${jobId}:p-final`,
          type: 'text',
          text: fallbackText,
        });
        if (lastSeenTs > lastAssistant.endMs) lastAssistant.endMs = lastSeenTs;
      } else {
        messages.push({
          role: 'assistant',
          id: `${jobId}:a-final`,
          message: {
            role: 'assistant',
            parts: [{ id: `${jobId}:p-final`, type: 'text', text: fallbackText }],
          },
          startMs: lastSeenTs,
          endMs: lastSeenTs,
        });
      }
    }
  }

  if (!isActive && typeof fallbackError === 'string' && fallbackError.trim()) {
    if (!messages.some((msg) => msg.role === 'error')) {
      messages.push({
        role: 'error',
        id: `${jobId}:job-error`,
        text: fallbackError.trim(),
      });
    }
  }

  return messages;
}
