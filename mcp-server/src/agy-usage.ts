import fs from "node:fs";
import path from "node:path";
import { getEffectiveHomeDir } from "./user-config.ts";
import type { UsageRange } from "./usage-analytics.ts";

export interface AgyUsageOptions {
  env?: NodeJS.ProcessEnv;
  brainDir?: string;
  range?: UsageRange | string;
  conversation_id?: string | null;
  now_ms?: number;
}

export interface AgyTokenTotals {
  conversation_count: number;
  subagent_count: number;
  step_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  prompt_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
  latest_context_tokens: number;
}

export interface AgyModelUsageRow {
  model: string;
  step_count: number;
  conversation_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  prompt_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
}

export interface AgyModelBreakdownRow {
  model: string;
  step_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  prompt_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
}

export interface AgyAgentUsageNode {
  conversation_id: string;
  parent_conversation_id: string | null;
  depth: number;
  kind: "main" | "subagent";
  role: string;
  type_name: string | null;
  title: string;
  model: string;
  models: string[];
  step_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  prompt_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
  last_activity_ms: number;
  latest_context_tokens: number;
  is_active: boolean;
  model_breakdown: AgyModelBreakdownRow[];
}

export interface AgyConversationUsageRow extends AgyAgentUsageNode {
  subagents: AgyAgentUsageNode[];
  subtree_step_count: number;
  subtree_input_tokens: number;
  subtree_cache_read_tokens: number;
  subtree_output_tokens: number;
  subtree_prompt_tokens: number;
  subtree_total_tokens: number;
  subtree_is_active: boolean;
}

export interface AgyUsageResult {
  available: boolean;
  brain_dir_found: boolean;
  totals: AgyTokenTotals;
  by_model: AgyModelUsageRow[];
  conversations: AgyConversationUsageRow[];
  has_active: boolean;
}

type JsonObject = Record<string, unknown>;

interface ParsedPlannerStep {
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  model: string;
  ts_ms: number;
  step_index: number | null;
  created_at_raw: string | null;
}

interface ParsedSubagentSpec {
  role: string;
  typeName: string | null;
}

interface ParsedEvent {
  scan_text: string | null;
  invoke_subagents: ParsedSubagentSpec[];
}

interface ParsedTranscript {
  title: string;
  events: ParsedEvent[];
  planner_steps: ParsedPlannerStep[];
  first_activity_ms: number | null;
  last_activity_ms: number | null;
  mtime_ms: number;
}

interface ModelAggregate {
  model: string;
  step_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  prompt_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
  conversation_ids: Set<string>;
}

interface NodeStats {
  conversation_id: string;
  step_count: number;
  input_tokens: number;
  cache_read_tokens: number;
  prompt_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
  model: string;
  models: string[];
  last_activity_ms: number;
  latest_context_tokens: number;
  is_active: boolean;
  model_breakdown: AgyModelBreakdownRow[];
  model_aggregates: Map<string, ModelAggregate>;
}

interface ChildLink {
  childId: string;
  role: string;
  typeName: string | null;
}

interface ParentLink {
  parentId: string;
  role: string;
  typeName: string | null;
}

const VALID_RANGES = new Set<UsageRange>(["all", "24h", "7d", "30d"]);
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TRANSCRIPT_CACHE = new Map<
  string,
  { sig: string; parsed: ParsedTranscript }
>();

export function clearAgyUsageCache(): void {
  TRANSCRIPT_CACHE.clear();
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function computeCacheHitPct(
  prompt_tokens: number,
  cache_read_tokens: number,
): number | null {
  if (prompt_tokens > 0 && cache_read_tokens > 0) {
    return round1(
      Math.min(100, (cache_read_tokens / prompt_tokens) * 100),
    );
  }
  return null;
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function normalizeRange(range: unknown): UsageRange {
  if (typeof range === "string" && VALID_RANGES.has(range as UsageRange)) {
    return range as UsageRange;
  }
  return "all";
}

function rangeCutoff(range: UsageRange, now: number): number | null {
  switch (range) {
    case "24h":
      return now - 24 * 60 * 60 * 1000;
    case "7d":
      return now - 7 * 24 * 60 * 60 * 1000;
    case "30d":
      return now - 30 * 24 * 60 * 60 * 1000;
    case "all":
    default:
      return null;
  }
}

function resolveBrainDir(
  env: NodeJS.ProcessEnv,
  override: string | undefined,
): string {
  const explicit = typeof override === "string" ? override.trim() : "";
  if (explicit) return explicit;
  const envDir =
    env.AGY_BRAIN_DIR?.trim() || env.ANTIGRAVITY_BRAIN_DIR?.trim();
  if (envDir) return envDir;
  return path.join(
    getEffectiveHomeDir(env),
    ".gemini",
    "antigravity",
    "brain",
  );
}

function parseOptionalTimestamp(value: unknown): number | null {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function unquoteString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let current = value.trim();
  for (let i = 0; i < 3; i += 1) {
    if (
      current.length >= 2 &&
      current.startsWith("\"") &&
      current.endsWith("\"")
    ) {
      try {
        const parsed: unknown = JSON.parse(current);
        if (typeof parsed === "string") {
          current = parsed.trim();
          continue;
        }
      } catch {
        // Not a JSON-quoted string; keep the trimmed raw value.
      }
    }
    break;
  }
  return current.length > 0 ? current : null;
}

function stringifySafe(value: unknown): string | null {
  try {
    const output = JSON.stringify(value);
    return typeof output === "string" ? output : null;
  } catch {
    return null;
  }
}

function defaultTitle(id: string): string {
  return `Conversation ${id.slice(0, 8)}`;
}

function extractTitle(content: string | null, id: string): string {
  if (content === null) return defaultTitle(id);
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content);
  const candidate = match?.[1] ?? content;
  const firstLine =
    candidate
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .find((line) => line.length > 0) ?? "";
  if (!firstLine) return defaultTitle(id);
  return firstLine.length > 64
    ? `${firstLine.slice(0, 63)}…`
    : firstLine;
}

function parseSubagentSpecs(rawToolCalls: unknown): ParsedSubagentSpec[] {
  if (!Array.isArray(rawToolCalls)) return [];
  const specs: ParsedSubagentSpec[] = [];
  for (const call of rawToolCalls) {
    if (!isObject(call) || call.name !== "invoke_subagent") continue;
    let rawArgs: unknown = call.args ?? call.arguments;
    if (typeof rawArgs === "string") {
      try {
        rawArgs = JSON.parse(rawArgs) as unknown;
      } catch {
        rawArgs = null;
      }
    }
    const args: JsonObject = isObject(rawArgs) ? rawArgs : {};
    const role =
      unquoteString(
        args.Role ?? args.role ?? args.RoleName ?? args.role_name,
      ) ?? "Subagent";
    const typeName = unquoteString(
      args.TypeName ??
        args.type_name ??
        args.typeName ??
        args.Type ??
        args.type,
    );
    specs.push({ role, typeName });
  }
  return specs;
}

function tokenSources(step: JsonObject): JsonObject[] {
  const sources: JsonObject[] = [step];
  for (const key of ["usage", "token_usage", "usage_metadata", "metadata"]) {
    const nested = step[key];
    if (isObject(nested)) sources.push(nested);
  }
  return sources;
}

function readTokenNumber(step: JsonObject, key: string): number {
  for (const source of tokenSources(step)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const value = source[key];
    if (typeof value === "number") return nonNegativeNumber(value);
  }
  return 0;
}

function readModel(step: JsonObject): string {
  for (const source of tokenSources(step)) {
    for (const key of ["model", "model_name", "modelName"]) {
      const value = source[key];
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) return trimmed;
      }
    }
  }
  return "unknown";
}

function parseTranscript(
  text: string,
  id: string,
  mtimeMs: number,
): ParsedTranscript {
  const events: ParsedEvent[] = [];
  const plannerSteps: ParsedPlannerStep[] = [];
  const seenStepSignatures = new Set<string>();
  let title: string | null = null;
  let firstActivity: number | null = null;
  let lastActivity: number | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isObject(value)) continue;

    const type = typeof value.type === "string" ? value.type : "";
    const content =
      typeof value.content === "string" ? value.content : null;
    const createdAt = parseOptionalTimestamp(value.created_at);
    if (createdAt !== null) {
      firstActivity =
        firstActivity === null
          ? createdAt
          : Math.min(firstActivity, createdAt);
      lastActivity =
        lastActivity === null
          ? createdAt
          : Math.max(lastActivity, createdAt);
    }

    if (title === null && type === "USER_INPUT") {
      title = extractTitle(content, id);
    }

    if (type === "PLANNER_RESPONSE") {
      const tsMs = createdAt ?? mtimeMs;
      const inputTokens = readTokenNumber(value, "input_tokens");
      const cacheReadTokens = readTokenNumber(value, "cache_read_tokens");
      const outputTokens = readTokenNumber(value, "output_tokens");
      const stepIndex =
        typeof value.step_index === "number" &&
        Number.isFinite(value.step_index)
          ? value.step_index
          : null;
      const createdAtRaw =
        typeof value.created_at === "string"
          ? value.created_at
          : typeof value.created_at === "number" &&
              Number.isFinite(value.created_at)
            ? String(value.created_at)
            : null;
      if (stepIndex !== null && createdAtRaw !== null) {
        const signature = JSON.stringify([
          stepIndex,
          createdAtRaw,
          inputTokens,
          cacheReadTokens,
          outputTokens,
        ]);
        if (seenStepSignatures.has(signature)) {
          // Exact log replay: skip the duplicate step (and its duplicate event).
          continue;
        }
        seenStepSignatures.add(signature);
      }
      plannerSteps.push({
        input_tokens: inputTokens,
        cache_read_tokens: cacheReadTokens,
        output_tokens: outputTokens,
        model: readModel(value),
        ts_ms: tsMs,
        step_index: stepIndex,
        created_at_raw: createdAtRaw,
      });
      firstActivity =
        firstActivity === null
          ? tsMs
          : Math.min(firstActivity, tsMs);
      lastActivity =
        lastActivity === null
          ? tsMs
          : Math.max(lastActivity, tsMs);
    }

    let scanText: string | null = content;
    if (
      scanText === null &&
      type === "GENERIC" &&
      value.content !== undefined &&
      value.content !== null
    ) {
      scanText = stringifySafe(value.content);
    }

    events.push({
      scan_text: scanText,
      invoke_subagents:
        type === "PLANNER_RESPONSE"
          ? parseSubagentSpecs(value.tool_calls)
          : [],
    });
  }

  return {
    title: title ?? defaultTitle(id),
    events,
    planner_steps: plannerSteps,
    first_activity_ms: firstActivity ?? mtimeMs,
    last_activity_ms: lastActivity ?? mtimeMs,
    mtime_ms: mtimeMs,
  };
}

function parseTranscriptFile(
  filePath: string,
  id: string,
): ParsedTranscript | null {
  const absPath = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const sig = `${stat.mtimeMs}:${stat.size}`;
  const cached = TRANSCRIPT_CACHE.get(absPath);
  if (cached && cached.sig === sig) return cached.parsed;
  let text: string;
  try {
    text = fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
  const parsed = parseTranscript(
    text.replace(/^\uFEFF/, ""),
    id,
    stat.mtimeMs,
  );
  TRANSCRIPT_CACHE.set(absPath, { sig, parsed });
  return parsed;
}

function parseAnnotationTitle(text: string): string | null {
  const match = /(?:^|[\s;{,])title\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text);
  const raw = match?.[1];
  if (raw === undefined) return null;
  const unescaped = raw.replace(/\\([\s\S])/g, (_full, ch: string) => {
    switch (ch) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "\\":
        return "\\";
      case "\"":
        return "\"";
      case "'":
        return "'";
      default:
        return ch;
    }
  });
  const trimmed = unescaped.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readAnnotationTitle(
  annotationsDir: string,
  id: string,
): string | null {
  const absPath = path.resolve(path.join(annotationsDir, `${id}.pbtxt`));
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > 65536) return null;
  let text: string;
  try {
    text = fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
  return parseAnnotationTitle(text.replace(/^\uFEFF/, ""));
}

function buildNodeStats(
  id: string,
  parsed: ParsedTranscript,
  cutoff: number | null,
  nowMs: number,
): NodeStats {
  const modelAggregates = new Map<string, ModelAggregate>();
  let stepCount = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let lastTs: number | null = null;
  let latestContextTs: number | null = null;
  let latestContextTokens = 0;

  for (const step of parsed.planner_steps) {
    if (cutoff !== null && step.ts_ms < cutoff) continue;
    stepCount += 1;
    inputTokens += step.input_tokens;
    cacheReadTokens += step.cache_read_tokens;
    outputTokens += step.output_tokens;
    lastTs =
      lastTs === null ? step.ts_ms : Math.max(lastTs, step.ts_ms);
    if (latestContextTs === null || step.ts_ms >= latestContextTs) {
      latestContextTs = step.ts_ms;
      latestContextTokens = step.input_tokens + step.cache_read_tokens;
    }

    let aggregate = modelAggregates.get(step.model);
    if (!aggregate) {
      aggregate = {
        model: step.model,
        step_count: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        prompt_tokens: 0,
        total_tokens: 0,
        cache_hit_pct: null,
        conversation_ids: new Set<string>([id]),
      };
      modelAggregates.set(step.model, aggregate);
    }
    aggregate.step_count += 1;
    aggregate.input_tokens += step.input_tokens;
    aggregate.cache_read_tokens += step.cache_read_tokens;
    aggregate.output_tokens += step.output_tokens;
  }

  const promptTokens = inputTokens + cacheReadTokens;
  const totalTokens = promptTokens + outputTokens;
  let dominantModel = "unknown";
  let bestTotal = -1;
  let bestSteps = -1;
  for (const aggregate of modelAggregates.values()) {
    aggregate.prompt_tokens =
      aggregate.input_tokens + aggregate.cache_read_tokens;
    aggregate.total_tokens =
      aggregate.prompt_tokens + aggregate.output_tokens;
    aggregate.cache_hit_pct = computeCacheHitPct(
      aggregate.prompt_tokens,
      aggregate.cache_read_tokens,
    );
    if (
      aggregate.total_tokens > bestTotal ||
      (aggregate.total_tokens === bestTotal &&
        aggregate.step_count > bestSteps) ||
      (aggregate.total_tokens === bestTotal &&
        aggregate.step_count === bestSteps &&
        compareIds(aggregate.model, dominantModel) < 0)
    ) {
      dominantModel = aggregate.model;
      bestTotal = aggregate.total_tokens;
      bestSteps = aggregate.step_count;
    }
  }

  const modelBreakdown: AgyModelBreakdownRow[] = [
    ...modelAggregates.values(),
  ]
    .map((aggregate) => ({
      model: aggregate.model,
      step_count: aggregate.step_count,
      input_tokens: aggregate.input_tokens,
      cache_read_tokens: aggregate.cache_read_tokens,
      output_tokens: aggregate.output_tokens,
      prompt_tokens: aggregate.prompt_tokens,
      total_tokens: aggregate.total_tokens,
      cache_hit_pct: aggregate.cache_hit_pct,
    }))
    .sort((a, b) => {
      if (b.total_tokens !== a.total_tokens) {
        return b.total_tokens - a.total_tokens;
      }
      if (b.step_count !== a.step_count) {
        return b.step_count - a.step_count;
      }
      return compareIds(a.model, b.model);
    });

  const isActive =
    nowMs - parsed.mtime_ms < 15_000 &&
    nowMs >= parsed.mtime_ms - 5_000;

  return {
    conversation_id: id,
    step_count: stepCount,
    input_tokens: inputTokens,
    cache_read_tokens: cacheReadTokens,
    prompt_tokens: promptTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    cache_hit_pct: computeCacheHitPct(promptTokens, cacheReadTokens),
    model: dominantModel,
    models: [...modelAggregates.keys()],
    last_activity_ms:
      lastTs ?? parsed.last_activity_ms ?? parsed.mtime_ms,
    latest_context_tokens: latestContextTokens,
    is_active: isActive,
    model_breakdown: modelBreakdown,
    model_aggregates: modelAggregates,
  };
}

function extractChildLinks(
  parentId: string,
  parsed: ParsedTranscript,
  brainIds: Map<string, string>,
  alreadyLinked: ReadonlySet<string>,
): ChildLink[] {
  const parentLower = parentId.toLowerCase();
  const pending: ParsedSubagentSpec[] = [];
  const linked = new Set<string>();
  const links: ChildLink[] = [];

  for (const event of parsed.events) {
    for (const spec of event.invoke_subagents) {
      pending.push(spec);
    }
    if (pending.length === 0) continue;
    const scanText = event.scan_text;
    if (scanText === null) continue;
    const pattern = new RegExp(UUID_PATTERN.source, UUID_PATTERN.flags);
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(scanText)) !== null) {
      if (pending.length === 0) break;
      const uuidLower = match[0].toLowerCase();
      if (!brainIds.has(uuidLower)) continue;
      if (uuidLower === parentLower) continue;
      if (linked.has(uuidLower) || alreadyLinked.has(uuidLower)) continue;
      const exactId = brainIds.get(uuidLower);
      if (!exactId) continue;
      linked.add(uuidLower);
      const spec = pending.shift();
      links.push({
        childId: exactId,
        role: spec?.role ?? "Subagent",
        typeName: spec?.typeName ?? null,
      });
    }
  }
  return links;
}

function buildLinkGraph(
  parsedById: Map<string, ParsedTranscript>,
  brainIds: Map<string, string>,
): {
  parentOf: Map<string, ParentLink>;
  childrenByParent: Map<string, ChildLink[]>;
} {
  const parentOf = new Map<string, ParentLink>();
  const childrenByParent = new Map<string, ChildLink[]>();
  const claimedChildren = new Set<string>();
  const parentIds = [...parsedById.keys()].sort(compareIds);
  for (const parentId of parentIds) {
    const parsed = parsedById.get(parentId);
    if (!parsed) continue;
    for (const link of extractChildLinks(
      parentId,
      parsed,
      brainIds,
      claimedChildren,
    )) {
      if (link.childId === parentId) continue;
      if (!parsedById.has(link.childId)) continue;
      if (parentOf.has(link.childId)) continue;
      claimedChildren.add(link.childId.toLowerCase());
      parentOf.set(link.childId, {
        parentId,
        role: link.role,
        typeName: link.typeName,
      });
      let children = childrenByParent.get(parentId);
      if (!children) {
        children = [];
        childrenByParent.set(parentId, children);
      }
      children.push({
        childId: link.childId,
        role: link.role,
        typeName: link.typeName,
      });
    }
  }
  return { parentOf, childrenByParent };
}

function buildAgentNode(
  id: string,
  parentId: string | null,
  depth: number,
  kind: "main" | "subagent",
  role: string,
  typeName: string | null,
  stats: NodeStats,
  parsed: ParsedTranscript,
): AgyAgentUsageNode {
  return {
    conversation_id: id,
    parent_conversation_id: parentId,
    depth,
    kind,
    role,
    type_name: typeName,
    title: parsed.title,
    model: stats.model,
    models: [...stats.models],
    step_count: stats.step_count,
    input_tokens: stats.input_tokens,
    cache_read_tokens: stats.cache_read_tokens,
    prompt_tokens: stats.prompt_tokens,
    output_tokens: stats.output_tokens,
    total_tokens: stats.total_tokens,
    cache_hit_pct: stats.cache_hit_pct,
    last_activity_ms: stats.last_activity_ms,
    latest_context_tokens: stats.latest_context_tokens,
    is_active: stats.is_active,
    model_breakdown: stats.model_breakdown.map((row) => ({ ...row })),
  };
}

function buildConversationRow(
  rootId: string,
  visited: Set<string>,
  childrenByParent: Map<string, ChildLink[]>,
  parsedById: Map<string, ParsedTranscript>,
  statsById: Map<string, NodeStats>,
): AgyConversationUsageRow {
  visited.add(rootId);
  const rootParsed = parsedById.get(rootId);
  const rootStats = statsById.get(rootId);
  if (!rootParsed || !rootStats) {
    throw new Error(`Missing AGY transcript data for ${rootId}`);
  }
  const base = buildAgentNode(
    rootId,
    null,
    0,
    "main",
    "Main Agent",
    null,
    rootStats,
    rootParsed,
  );
  const subagents: AgyAgentUsageNode[] = [];

  const walk = (parentId: string, depth: number): void => {
    const links = childrenByParent.get(parentId) ?? [];
    for (const link of links) {
      const childId = link.childId;
      if (visited.has(childId)) continue;
      const childParsed = parsedById.get(childId);
      const childStats = statsById.get(childId);
      if (!childParsed || !childStats) continue;
      visited.add(childId);
      subagents.push(
        buildAgentNode(
          childId,
          parentId,
          depth,
          "subagent",
          link.role,
          link.typeName,
          childStats,
          childParsed,
        ),
      );
      walk(childId, depth + 1);
    }
  };
  walk(rootId, 1);

  let subtreeStepCount = base.step_count;
  let subtreeInputTokens = base.input_tokens;
  let subtreeCacheReadTokens = base.cache_read_tokens;
  let subtreeOutputTokens = base.output_tokens;
  let subtreePromptTokens = base.prompt_tokens;
  let subtreeTotalTokens = base.total_tokens;
  let subtreeIsActive = base.is_active;
  for (const subagent of subagents) {
    subtreeStepCount += subagent.step_count;
    subtreeInputTokens += subagent.input_tokens;
    subtreeCacheReadTokens += subagent.cache_read_tokens;
    subtreeOutputTokens += subagent.output_tokens;
    subtreePromptTokens += subagent.prompt_tokens;
    subtreeTotalTokens += subagent.total_tokens;
    if (subagent.is_active) subtreeIsActive = true;
  }

  return {
    ...base,
    subagents,
    subtree_step_count: subtreeStepCount,
    subtree_input_tokens: subtreeInputTokens,
    subtree_cache_read_tokens: subtreeCacheReadTokens,
    subtree_output_tokens: subtreeOutputTokens,
    subtree_prompt_tokens: subtreePromptTokens,
    subtree_total_tokens: subtreeTotalTokens,
    subtree_is_active: subtreeIsActive,
  };
}

function findCycleMembers(
  remaining: Set<string>,
  parentOf: Map<string, ParentLink>,
): Set<string> {
  const members = new Set<string>();
  for (const start of [...remaining].sort(compareIds)) {
    if (members.has(start)) continue;
    const pathNodes: string[] = [];
    const indices = new Map<string, number>();
    let current: string | null = start;
    while (current !== null && remaining.has(current)) {
      const seenIndex = indices.get(current);
      if (seenIndex !== undefined) {
        for (let i = seenIndex; i < pathNodes.length; i += 1) {
          const nodeId = pathNodes[i];
          if (nodeId !== undefined) members.add(nodeId);
        }
        break;
      }
      indices.set(current, pathNodes.length);
      pathNodes.push(current);
      const parent = parentOf.get(current);
      if (!parent) break;
      current = parent.parentId;
    }
  }
  return members;
}

function compareRootCandidates(
  a: string,
  b: string,
  parsedById: Map<string, ParsedTranscript>,
): number {
  const aParsed = parsedById.get(a);
  const bParsed = parsedById.get(b);
  const aFirst = aParsed?.first_activity_ms ?? Number.POSITIVE_INFINITY;
  const bFirst = bParsed?.first_activity_ms ?? Number.POSITIVE_INFINITY;
  if (aFirst !== bFirst) return aFirst - bFirst;
  return compareIds(a, b);
}

function emptyTotals(): AgyTokenTotals {
  return {
    conversation_count: 0,
    subagent_count: 0,
    step_count: 0,
    input_tokens: 0,
    cache_read_tokens: 0,
    prompt_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_hit_pct: null,
    latest_context_tokens: 0,
  };
}

function emptyResult(brainDirFound: boolean): AgyUsageResult {
  return {
    available: false,
    brain_dir_found: brainDirFound,
    totals: emptyTotals(),
    by_model: [],
    conversations: [],
    has_active: false,
  };
}

export function computeAgyUsage(
  options: AgyUsageOptions = {},
): AgyUsageResult {
  const env = options.env ?? process.env;
  const brainDir = path.resolve(resolveBrainDir(env, options.brainDir));
  const now =
    typeof options.now_ms === "number" &&
    Number.isFinite(options.now_ms)
      ? options.now_ms
      : Date.now();
  const range = normalizeRange(options.range);
  const cutoff = rangeCutoff(range, now);
  const conversationFilter =
    typeof options.conversation_id === "string" &&
    options.conversation_id.trim()
      ? options.conversation_id.trim()
      : null;

  let brainDirFound = false;
  try {
    brainDirFound = fs.statSync(brainDir).isDirectory();
  } catch {
    brainDirFound = false;
  }
  if (!brainDirFound) return emptyResult(false);

  const brainIds = new Map<string, string>();
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    brainIds.set(entry.name.toLowerCase(), entry.name);
  }

  const parsedById = new Map<string, ParsedTranscript>();
  const annotationsDir = path.join(path.dirname(brainDir), "annotations");
  for (const id of [...brainIds.values()].sort(compareIds)) {
    const transcriptPath = path.join(
      brainDir,
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const parsed = parseTranscriptFile(transcriptPath, id);
    if (parsed) {
      const annotationTitle = readAnnotationTitle(annotationsDir, id);
      parsedById.set(
        id,
        annotationTitle !== null
          ? { ...parsed, title: annotationTitle }
          : parsed,
      );
    }
  }

  const statsById = new Map<string, NodeStats>();
  for (const id of [...parsedById.keys()].sort(compareIds)) {
    const parsed = parsedById.get(id);
    if (!parsed) continue;
    statsById.set(id, buildNodeStats(id, parsed, cutoff, now));
  }

  const { parentOf, childrenByParent } = buildLinkGraph(
    parsedById,
    brainIds,
  );
  const visited = new Set<string>();
  const rows: AgyConversationUsageRow[] = [];
  const nodeIds = [...parsedById.keys()].sort(compareIds);

  for (const id of nodeIds) {
    if (visited.has(id)) continue;
    const parentLink = parentOf.get(id);
    if (!parentLink || !parsedById.has(parentLink.parentId)) {
      rows.push(
        buildConversationRow(
          id,
          visited,
          childrenByParent,
          parsedById,
          statsById,
        ),
      );
    }
  }

  while (true) {
    const remaining = new Set<string>();
    for (const id of nodeIds) {
      if (!visited.has(id)) remaining.add(id);
    }
    if (remaining.size === 0) break;
    const cycles = findCycleMembers(remaining, parentOf);
    const pool =
      cycles.size > 0 ? [...cycles].sort(compareIds) : [...remaining].sort(compareIds);
    let chosen = pool[0];
    if (chosen === undefined) break;
    for (let i = 1; i < pool.length; i += 1) {
      const candidate = pool[i];
      if (
        candidate !== undefined &&
        compareRootCandidates(candidate, chosen, parsedById) < 0
      ) {
        chosen = candidate;
      }
    }
    rows.push(
      buildConversationRow(
        chosen,
        visited,
        childrenByParent,
        parsedById,
        statsById,
      ),
    );
  }

  let selectedRows = rows;
  if (conversationFilter !== null) {
    const filterLower = conversationFilter.toLowerCase();
    selectedRows = selectedRows.filter(
      (row) => row.conversation_id.toLowerCase() === filterLower,
    );
  }
  selectedRows = selectedRows.filter((row) => row.subtree_step_count > 0);

  const conversations = [...selectedRows].sort((a, b) => {
    if (b.last_activity_ms !== a.last_activity_ms) {
      return b.last_activity_ms - a.last_activity_ms;
    }
    return compareIds(a.conversation_id, b.conversation_id);
  });

  let subagentCount = 0;
  let totalSteps = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  const modelBuckets = new Map<
    string,
    {
      model: string;
      step_count: number;
      input_tokens: number;
      cache_read_tokens: number;
      output_tokens: number;
      conversation_ids: Set<string>;
    }
  >();

  for (const conversation of conversations) {
    subagentCount += conversation.subagents.length;
    const nodes: AgyAgentUsageNode[] = [
      conversation,
      ...conversation.subagents,
    ];
    for (const node of nodes) {
      const stats = statsById.get(node.conversation_id);
      if (!stats) continue;
      totalSteps += stats.step_count;
      totalInput += stats.input_tokens;
      totalCacheRead += stats.cache_read_tokens;
      totalOutput += stats.output_tokens;
      for (const modelAggregate of stats.model_aggregates.values()) {
        let bucket = modelBuckets.get(modelAggregate.model);
        if (!bucket) {
          bucket = {
            model: modelAggregate.model,
            step_count: 0,
            input_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 0,
            conversation_ids: new Set<string>(),
          };
          modelBuckets.set(modelAggregate.model, bucket);
        }
        bucket.step_count += modelAggregate.step_count;
        bucket.input_tokens += modelAggregate.input_tokens;
        bucket.cache_read_tokens += modelAggregate.cache_read_tokens;
        bucket.output_tokens += modelAggregate.output_tokens;
        for (const conversationId of modelAggregate.conversation_ids) {
          bucket.conversation_ids.add(conversationId);
        }
      }
    }
  }

  const totalPrompt = totalInput + totalCacheRead;
  const totalTokens = totalPrompt + totalOutput;
  let latestContextTokens = 0;
  if (conversations.length > 0) {
    const mostRecentActivity = conversations[0]!.last_activity_ms;
    for (const conversation of conversations) {
      if (
        conversation.last_activity_ms === mostRecentActivity &&
        conversation.latest_context_tokens > latestContextTokens
      ) {
        latestContextTokens = conversation.latest_context_tokens;
      }
    }
  }
  const totals: AgyTokenTotals = {
    conversation_count: conversations.length,
    subagent_count: subagentCount,
    step_count: totalSteps,
    input_tokens: totalInput,
    cache_read_tokens: totalCacheRead,
    prompt_tokens: totalPrompt,
    output_tokens: totalOutput,
    total_tokens: totalTokens,
    cache_hit_pct: computeCacheHitPct(totalPrompt, totalCacheRead),
    latest_context_tokens: latestContextTokens,
  };

  const by_model: AgyModelUsageRow[] = [...modelBuckets.values()]
    .map((bucket) => {
      const promptTokens =
        bucket.input_tokens + bucket.cache_read_tokens;
      const totalModelTokens = promptTokens + bucket.output_tokens;
      return {
        model: bucket.model,
        step_count: bucket.step_count,
        conversation_count: bucket.conversation_ids.size,
        input_tokens: bucket.input_tokens,
        cache_read_tokens: bucket.cache_read_tokens,
        prompt_tokens: promptTokens,
        output_tokens: bucket.output_tokens,
        total_tokens: totalModelTokens,
        cache_hit_pct: computeCacheHitPct(
          promptTokens,
          bucket.cache_read_tokens,
        ),
      };
    })
    .sort((a, b) => {
      if (b.total_tokens !== a.total_tokens) {
        return b.total_tokens - a.total_tokens;
      }
      if (b.step_count !== a.step_count) {
        return b.step_count - a.step_count;
      }
      return compareIds(a.model, b.model);
    });

  return {
    available:
      brainDirFound && (conversations.length > 0 || brainIds.size > 0),
    brain_dir_found: brainDirFound,
    totals,
    by_model,
    conversations,
    has_active: conversations.some(
      (conversation) => conversation.subtree_is_active,
    ),
  };
}
