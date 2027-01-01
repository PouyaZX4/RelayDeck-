import test from "node:test";
import assert from "node:assert/strict";
import {
  extractDomain,
  groupMessageParts,
  isDebugFlagEnabled,
  isSafeHttpUrl,
  mapEventsToThreadLog,
  normalizeToolName,
  parseSearchResults,
  parseToolInput,
  stepErrorNote,
  stepLabel,
  summarizeSteps,
} from "../../web/src/activity-log.ts";
import type {
  ActivityStep,
  ActivityStreamEvent,
  MessagePart,
  ThreadLogMessage,
} from "../../web/src/activity-log.ts";

type ToolActivityStep = Extract<ActivityStep, { type: "tool" }>;
type AssistantLogEntry = Extract<ThreadLogMessage, { role: "assistant" }>;
type ErrorLogEntry = Extract<ThreadLogMessage, { role: "error" }>;

function asTool(part: ActivityStep | undefined): ToolActivityStep {
  assert.equal(part?.type, "tool");
  return part as ToolActivityStep;
}

function assistantParts(log: ThreadLogMessage[], index = 0): MessagePart[] {
  const messages = log.filter(
    (entry): entry is AssistantLogEntry => entry.role === "assistant",
  );
  const message = messages[index];
  assert.ok(message, `expected assistant message at index ${index}`);
  return message.message.parts;
}

function firstAssistant(log: ThreadLogMessage[]): AssistantLogEntry {
  const message = log.find(
    (entry): entry is AssistantLogEntry => entry.role === "assistant",
  );
  assert.ok(message, "expected an assistant message");
  return message;
}

function firstError(log: ThreadLogMessage[]): ErrorLogEntry {
  const message = log.find((entry): entry is ErrorLogEntry => entry.role === "error");
  assert.ok(message, "expected an error message");
  return message;
}

test("sample activity payload groups, labels, summarizes, and explains failures", () => {
  const query = "مینی پی سی دیجیکالا";
  const thinking: ActivityStep = {
    id: "job:p-1",
    type: "thinking",
    text: "اول دیجی‌کالا رو چک می‌کنم.",
    status: "done",
  };
  const search: ActivityStep = {
    id: "job:p-2",
    type: "tool",
    name: "web_search",
    status: "done",
    input: { query },
    results: [{ title: "Mini PC", url: "https://www.digikala.com/search/?q=mini-pc" }],
  };
  const failedFetch: ActivityStep = {
    id: "job:p-3",
    type: "tool",
    name: "web_fetch",
    status: "error",
    input: { url: "https://www.digikala.com/product/1" },
  };
  const text: MessagePart = {
    id: "job:p-4",
    type: "text",
    text: "نتیجه آماده است.",
  };

  const groups = groupMessageParts([thinking, search, failedFetch, text]);
  assert.equal(groups.length, 2);
  assert.ok(Array.isArray(groups[0]));
  assert.equal((groups[0] as ActivityStep[]).length, 3);
  assert.equal((groups[1] as MessagePart).type, "text");

  const orderedGroups = groupMessageParts([
    text,
    thinking,
    search,
    { id: "job:p-5", type: "text", text: "پایان" },
    failedFetch,
  ]);
  assert.deepEqual(
    orderedGroups.map((group) => (Array.isArray(group) ? `steps:${group.length}` : group.type)),
    ["text", "steps:2", "text", "steps:1"],
  );

  assert.equal(stepLabel(thinking), "Thinking");
  assert.equal(stepLabel(search), `Searching “${query}”`);
  assert.equal(stepLabel(failedFetch), "Reading digikala.com");
  assert.equal(
    stepLabel({ id: "job:p-6", type: "tool", name: "bash", status: "done", input: {} }),
    "Using bash",
  );

  assert.equal(summarizeSteps([thinking, search, failedFetch]), "Ran 1 search");
  assert.equal(stepErrorNote(failedFetch), "Couldn’t open this page");
  assert.equal(
    stepErrorNote({ id: "job:p-7", type: "tool", name: "bash", status: "error", input: {} }),
    "This step failed",
  );

  assert.equal(extractDomain("https://www.digikala.com/product/1?x=1"), "digikala.com");
  assert.equal(extractDomain("https://sub.example.org/a"), "sub.example.org");
  assert.equal(extractDomain("not a url"), "not a url");
  assert.equal(extractDomain(undefined), "");
  assert.equal(extractDomain(""), "");
});

test("helper sanitizers and tool normalizers behave predictably", () => {
  assert.equal(normalizeToolName("Tool call: WebSearch"), "web_search");
  assert.equal(normalizeToolName("Tool result: fetch_url"), "web_fetch");
  assert.equal(normalizeToolName("Tool error: browse_url"), "web_fetch");
  assert.equal(normalizeToolName("Tool call: bash"), "bash");
  assert.equal(normalizeToolName("  Tool call:  Custom_Tool  "), "custom_tool");

  assert.deepEqual(parseToolInput('{"query":"mini pc","url":"https://example.com"}'), {
    query: "mini pc",
    url: "https://example.com",
  });
  assert.deepEqual(parseToolInput("not json"), {});
  assert.deepEqual(parseToolInput(""), {});
  assert.deepEqual(parseToolInput('"https://example.com/path"'), {
    url: "https://example.com/path",
  });
  assert.deepEqual(parseToolInput('"plain query"'), { query: "plain query" });

  assert.equal(isSafeHttpUrl("https://example.com"), true);
  assert.equal(isSafeHttpUrl("http://example.com/path?q=1"), true);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpUrl("data:text/html,hi"), false);
  assert.equal(isSafeHttpUrl("ftp://example.com/file"), false);
  assert.equal(isSafeHttpUrl("/relative/path"), false);
  assert.equal(isSafeHttpUrl("not a url"), false);
});

test("mapEventsToThreadLog preserves text → thinking → tool → text stream order", () => {
  const query = "relay deck activity log";
  const searchPayload = JSON.stringify({ query });
  const resultPayload = JSON.stringify({
    results: [{ title: "Relay Deck", url: "https://example.com/relay" }],
  });
  const events: ActivityStreamEvent[] = [
    { seq: 1, ts_ms: 100, kind: "status", title: "User prompt", text: "Find Relay Deck" },
    { seq: 2, ts_ms: 110, kind: "message", title: "Assistant message", text: "Let me look." },
    { seq: 3, ts_ms: 120, kind: "thinking", title: "Thinking", text: "Need to search." },
    { seq: 4, ts_ms: 130, kind: "tool_call", title: "Tool call: web_search", text: searchPayload },
    { seq: 5, ts_ms: 140, kind: "tool_result", title: "Tool result: web_search", text: resultPayload },
    { seq: 6, ts_ms: 150, kind: "message", title: "Assistant message", text: "Final answer." },
  ];

  const log = mapEventsToThreadLog(events, {
    jobId: "job",
    isActive: false,
    status: "done",
  });
  assert.equal(log.length, 2);
  const user = log[0];
  assert.equal(user.role, "user");
  if (user.role === "user") {
    assert.equal(user.text, "Find Relay Deck");
    assert.equal(user.id, "job:u-1");
    assert.equal(user.seq, 1);
  } else {
    assert.fail("expected user message");
  }

  const parts = assistantParts(log);
  assert.deepEqual(
    parts.map((part) => part.type),
    ["text", "thinking", "tool", "text"],
  );
  const text1 = parts[0];
  const thinking = parts[1];
  const tool = asTool(parts[2]);
  const text2 = parts[3];
  assert.equal(text1.type === "text" ? text1.text : "", "Let me look.");
  assert.equal(text1.id, "job:p-2");
  assert.equal(thinking.type === "thinking" ? thinking.text : "", "Need to search.");
  assert.equal(thinking.type === "thinking" ? thinking.status : "", "done");
  assert.equal(tool.name, "web_search");
  assert.equal(tool.status, "done");
  assert.equal(tool.input.query, query);
  assert.equal(tool.rawInput, searchPayload);
  assert.equal(tool.rawOutput, resultPayload);
  assert.deepEqual(tool.results, [
    { title: "Relay Deck", url: "https://example.com/relay" },
  ]);
  assert.equal(tool.id, "job:p-4");
  assert.equal(text2.type === "text" ? text2.text : "", "Final answer.");

  const assistant = firstAssistant(log);
  assert.equal(assistant.id, "job:a-2");
  assert.equal(assistant.startMs, 110);
  assert.equal(assistant.endMs, 150);
});

test("streaming delta chunks append without losing order", () => {
  const events: ActivityStreamEvent[] = [
    { seq: 1, ts_ms: 1, kind: "message", title: "Assistant message (delta)", text: "Hel" },
    { seq: 2, ts_ms: 2, kind: "message", title: "Assistant chunk", text: "lo" },
    { seq: 3, ts_ms: 3, kind: "thinking", title: "Thinking delta", text: "Step" },
    { seq: 4, ts_ms: 4, kind: "thinking", title: "Thinking append", text: " one" },
    { seq: 5, ts_ms: 5, kind: "tool_call", title: "Tool call: bash", text: '{"command":"ls"}' },
    { seq: 6, ts_ms: 6, kind: "tool_result", title: "Tool result: bash", text: "ok" },
    { seq: 7, ts_ms: 7, kind: "message", title: "Assistant message", text: "Done" },
  ];

  const log = mapEventsToThreadLog(events, {
    jobId: "j",
    isActive: true,
    status: "running",
  });
  const parts = assistantParts(log);
  assert.deepEqual(
    parts.map((part) => part.type),
    ["text", "thinking", "tool", "text"],
  );
  const first = parts[0];
  const thinking = parts[1];
  const tool = asTool(parts[2]);
  const last = parts[3];
  assert.equal(first.type === "text" ? first.text : "", "Hello");
  assert.equal(thinking.type === "thinking" ? thinking.text : "", "Step one");
  assert.equal(thinking.type === "thinking" ? thinking.status : "", "done");
  assert.equal(tool.name, "bash");
  assert.equal(tool.status, "done");
  assert.equal(last.type === "text" ? last.text : "", "Done");

  const reloadedDeltas = mapEventsToThreadLog(events.slice(2, 4), {
    jobId: "j",
    isActive: false,
    status: "done",
  });
  const reloadedParts = assistantParts(reloadedDeltas);
  assert.equal(reloadedParts.length, 1);
  const reloadedThinking = reloadedParts[0];
  assert.equal(
    reloadedThinking?.type === "thinking" ? reloadedThinking.text : "",
    "Step one",
  );
  assert.equal(
    reloadedThinking?.type === "thinking" ? reloadedThinking.status : "",
    "done",
  );
});

test("status transitions finalize running steps honestly", () => {
  const loneThinking = mapEventsToThreadLog(
    [{ seq: 1, ts_ms: 10, kind: "thinking", title: "Thinking", text: "Working" }],
    { jobId: "j", isActive: true, status: "running" },
  );
  const loneThinkingParts = assistantParts(loneThinking);
  assert.equal(
    loneThinkingParts[0]?.type === "thinking" ? loneThinkingParts[0].status : "",
    "running",
  );

  const events: ActivityStreamEvent[] = [
    { seq: 1, ts_ms: 10, kind: "thinking", title: "Thinking", text: "Working" },
    { seq: 2, ts_ms: 20, kind: "tool_call", title: "Tool call: bash", text: '{"command":"ls"}' },
  ];

  const active = mapEventsToThreadLog(events, {
    jobId: "j",
    isActive: true,
    status: "running",
  });
  const activeParts = assistantParts(active);
  assert.equal(activeParts[0]?.type === "thinking" ? activeParts[0].status : "", "done");
  assert.equal(asTool(activeParts[1] as ActivityStep).status, "running");

  const done = mapEventsToThreadLog(events, {
    jobId: "j",
    isActive: false,
    status: "done",
  });
  const doneParts = assistantParts(done);
  assert.equal(doneParts[0]?.type === "thinking" ? doneParts[0].status : "", "done");
  assert.equal(asTool(doneParts[1] as ActivityStep).status, "done");

  const cancelled = mapEventsToThreadLog(events, {
    jobId: "j",
    isActive: false,
    status: "cancelled",
  });
  const cancelledParts = assistantParts(cancelled);
  assert.equal(cancelledParts[0]?.type === "thinking" ? cancelledParts[0].status : "", "done");
  assert.equal(asTool(cancelledParts[1] as ActivityStep).status, "error");

  const failed = mapEventsToThreadLog(events, {
    jobId: "j",
    isActive: false,
    status: "error",
  });
  const failedParts = assistantParts(failed);
  assert.equal(failedParts[0]?.type === "thinking" ? failedParts[0].status : "", "done");
  assert.equal(asTool(failedParts[1] as ActivityStep).status, "error");

  const resultError = mapEventsToThreadLog(
    [
      { seq: 1, ts_ms: 1, kind: "tool_call", title: "Tool call: bash", text: '{"command":"false"}' },
      { seq: 2, ts_ms: 2, kind: "tool_result", title: "Tool error: bash", text: "failed" },
    ],
    { jobId: "j", isActive: true, status: "running" },
  );
  assert.equal(asTool(assistantParts(resultError)[0] as ActivityStep).status, "error");
});

test("full reload mapping equals incremental streaming mapping without mutating events", () => {
  const events: ActivityStreamEvent[] = [
    { seq: 1, ts_ms: 1, kind: "status", title: "User prompt", text: "Check things" },
    { seq: 2, ts_ms: 2, kind: "thinking", title: "Thinking", text: "Investigating" },
    { seq: 3, ts_ms: 3, kind: "tool_call", title: "Tool call: web_search", text: '{"query":"relay"}' },
    {
      seq: 4,
      ts_ms: 4,
      kind: "tool_result",
      title: "Tool result: web_search",
      text: JSON.stringify({ results: [{ title: "Relay", url: "https://relay.example/" }] }),
    },
    { seq: 5, ts_ms: 5, kind: "message", title: "Assistant message", text: "Found it." },
  ];
  const snapshot = structuredClone(events);
  const options = { jobId: "reload", isActive: false, status: "done" };
  const allAtOnce = mapEventsToThreadLog(events, options);

  let incremental: ThreadLogMessage[] = [];
  for (let i = 1; i <= events.length; i += 1) {
    incremental = mapEventsToThreadLog(events.slice(0, i), options);
  }
  assert.deepEqual(incremental, allAtOnce);
  assert.deepEqual(events, snapshot);
});

test("failed web_fetch and generic tool results surface quiet error notes", () => {
  const fetchLog = mapEventsToThreadLog(
    [
      {
        seq: 1,
        ts_ms: 1,
        kind: "tool_call",
        title: "Tool call: web_fetch",
        text: '{"url":"https://www.example.com/missing"}',
      },
      { seq: 2, ts_ms: 2, kind: "tool_result", title: "Tool error: web_fetch", text: "404" },
    ],
    { jobId: "j", isActive: false, status: "done" },
  );
  const fetchPart = asTool(assistantParts(fetchLog)[0] as ActivityStep);
  assert.equal(fetchPart.name, "web_fetch");
  assert.equal(fetchPart.status, "error");
  assert.equal(fetchPart.rawOutput, "404");
  assert.equal(extractDomain(fetchPart.input.url), "example.com");
  assert.equal(stepErrorNote(fetchPart), "Couldn’t open this page");

  const bashLog = mapEventsToThreadLog(
    [
      {
        seq: 1,
        ts_ms: 1,
        kind: "tool_call",
        title: "Tool call: bash",
        text: '{"command":"false"}',
      },
      { seq: 2, ts_ms: 2, kind: "tool_result", title: "Command result (exit 1)", text: "failed" },
    ],
    { jobId: "j", isActive: false, status: "done" },
  );
  const bashPart = asTool(assistantParts(bashLog)[0] as ActivityStep);
  assert.equal(bashPart.name, "bash");
  assert.equal(bashPart.status, "error");
  assert.equal(stepErrorNote(bashPart), "This step failed");

  const zeroExitLog = mapEventsToThreadLog(
    [
      {
        seq: 1,
        ts_ms: 1,
        kind: "tool_call",
        title: "Tool call: bash",
        text: '{"command":"true"}',
      },
      { seq: 2, ts_ms: 2, kind: "tool_result", title: "Command result (exit 0)", text: "ok" },
    ],
    { jobId: "j", isActive: false, status: "done" },
  );
  assert.equal(asTool(assistantParts(zeroExitLog)[0] as ActivityStep).status, "done");
});

test("search result extraction handles JSON, markdown, dedupe, caps, and unsafe URLs", () => {
  const jsonResults = JSON.stringify({
    results: [
      { title: "First", url: "https://example.com/a" },
      { url: "https://www.example.org/b" },
      { title: "Script", url: "javascript:alert(1)" },
      { title: "Data", url: "data:text/html,hi" },
      { title: "Duplicate", url: "https://example.com/a" },
    ],
  });
  assert.deepEqual(parseSearchResults(jsonResults), [
    { title: "First", url: "https://example.com/a" },
    { title: "example.org", url: "https://www.example.org/b" },
  ]);

  assert.deepEqual(
    parseSearchResults(JSON.stringify([{ title: "Direct", url: "http://direct.example/a" }])),
    [{ title: "Direct", url: "http://direct.example/a" }],
  );

  const markdown = [
    "1. [Alpha](https://alpha.example/one)",
    "2. [Alpha duplicate](https://alpha.example/one)",
    "3. [Beta](https://beta.example/two)",
    "4. [Bad](javascript:alert(1))",
    "5. [Data](data:text/plain,hi)",
  ].join("\n");
  assert.deepEqual(parseSearchResults(markdown), [
    { title: "Alpha", url: "https://alpha.example/one" },
    { title: "Beta", url: "https://beta.example/two" },
  ]);

  assert.equal(parseSearchResults("[Bad](javascript:alert(1))"), undefined);
  assert.equal(
    parseSearchResults(JSON.stringify({ items: [{ title: "Bad", url: "data:text/html,x" }] })),
    undefined,
  );
  assert.equal(parseSearchResults(""), undefined);

  const many = Array.from({ length: 25 }, (_, index) => ({
    title: `Result ${index}`,
    url: `https://example.com/${index}`,
  }));
  assert.equal(parseSearchResults(JSON.stringify({ data: many }))?.length, 20);

  const searchLog = mapEventsToThreadLog(
    [
      {
        seq: 1,
        ts_ms: 1,
        kind: "tool_call",
        title: "Tool call: web_search",
        text: '{"query":"alpha beta"}',
      },
      { seq: 2, ts_ms: 2, kind: "tool_result", title: "Tool result: web_search", text: markdown },
    ],
    { jobId: "j", isActive: false, status: "done" },
  );
  const searchPart = asTool(assistantParts(searchLog)[0] as ActivityStep);
  assert.equal(searchPart.results?.length, 2);
  assert.equal(searchPart.results?.[0]?.url, "https://alpha.example/one");
  assert.ok(
    searchPart.results?.every((result) => isSafeHttpUrl(result.url)),
    "all attached result URLs must be safe http(s) URLs",
  );
});

test("Persian prompt, thinking, and search query are preserved verbatim", () => {
  const persianThinking = "اول دیجی‌کالا رو چک می‌کنم.";
  const persianQuery = "مینی پی سی دیجیکالا";
  const events: ActivityStreamEvent[] = [
    { seq: 1, ts_ms: 1, kind: "status", title: "User prompt", text: "سلام" },
    { seq: 2, ts_ms: 2, kind: "thinking", title: "Thinking", text: persianThinking },
    {
      seq: 3,
      ts_ms: 3,
      kind: "tool_call",
      title: "Tool call: web_search",
      text: JSON.stringify({ query: persianQuery }),
    },
    { seq: 4, ts_ms: 4, kind: "tool_result", title: "Tool result: web_search", text: "[]" },
  ];

  const log = mapEventsToThreadLog(events, {
    jobId: "fa",
    isActive: false,
    status: "done",
  });
  const user = log[0];
  assert.equal(user.role, "user");
  if (user.role === "user") assert.equal(user.text, "سلام");
  else assert.fail("expected user message");

  const parts = assistantParts(log);
  const thinking = parts[0];
  assert.equal(thinking?.type, "thinking");
  if (thinking?.type === "thinking") assert.equal(thinking.text, persianThinking);
  else assert.fail("expected thinking part");

  const tool = asTool(parts[1] as ActivityStep);
  assert.equal(tool.input.query, persianQuery);
  assert.equal(stepLabel(tool), `Searching “${persianQuery}”`);
});

test("never invents thinking parts when no thinking event exists", () => {
  const log = mapEventsToThreadLog(
    [
      { seq: 1, ts_ms: 1, kind: "message", title: "Assistant message", text: "Checking." },
      { seq: 2, ts_ms: 2, kind: "tool_call", title: "Tool call: bash", text: '{"command":"ls"}' },
      { seq: 3, ts_ms: 3, kind: "tool_result", title: "Tool result: bash", text: "ok" },
      { seq: 4, ts_ms: 4, kind: "message", title: "Assistant message", text: "All done." },
    ],
    { jobId: "j", isActive: false, status: "done" },
  );
  const parts = assistantParts(log);
  assert.equal(parts.some((part) => part.type === "thinking"), false);
  assert.deepEqual(
    parts.map((part) => part.type),
    ["text", "tool", "text"],
  );
});

test("debug flag helper checks query params, storage, and global flag", () => {
  assert.equal(isDebugFlagEnabled(), false);
  assert.equal(isDebugFlagEnabled({}), false);
  assert.equal(isDebugFlagEnabled({ search: "" }), false);
  assert.equal(isDebugFlagEnabled({ search: "?foo=1" }), false);
  assert.equal(isDebugFlagEnabled({ search: "?debug=0" }), false);
  assert.equal(isDebugFlagEnabled({ search: "?debug=1" }), true);
  assert.equal(isDebugFlagEnabled({ search: "?foo=bar&debug=true" }), true);
  assert.equal(isDebugFlagEnabled({ search: "debug=1" }), true);
  assert.equal(isDebugFlagEnabled({ storageValue: "1" }), true);
  assert.equal(isDebugFlagEnabled({ storageValue: "true" }), true);
  assert.equal(isDebugFlagEnabled({ storageValue: "0" }), false);
  assert.equal(isDebugFlagEnabled({ storageValue: null }), false);
  assert.equal(isDebugFlagEnabled({ globalFlag: true }), true);
  assert.equal(isDebugFlagEnabled({ globalFlag: "true" }), false);
  assert.equal(isDebugFlagEnabled({ globalFlag: 1 }), false);
});

test("summarizeSteps covers search/page counts and fallback summaries", () => {
  const thinking: ActivityStep = {
    id: "t",
    type: "thinking",
    text: "Thinking",
    status: "done",
  };
  const doneSearch: ActivityStep = {
    id: "s1",
    type: "tool",
    name: "web_search",
    status: "done",
    input: { query: "q" },
  };
  const donePage: ActivityStep = {
    id: "f1",
    type: "tool",
    name: "web_fetch",
    status: "done",
    input: { url: "https://example.com" },
  };
  const failedSearch: ActivityStep = {
    id: "s2",
    type: "tool",
    name: "web_search",
    status: "error",
    input: { query: "q2" },
  };
  const failedPage: ActivityStep = {
    id: "f2",
    type: "tool",
    name: "web_fetch",
    status: "error",
    input: { url: "https://example.org" },
  };
  const failedOther: ActivityStep = {
    id: "b1",
    type: "tool",
    name: "bash",
    status: "error",
    input: {},
  };

  assert.equal(summarizeSteps([doneSearch]), "Ran 1 search");
  assert.equal(summarizeSteps([donePage]), "Read 1 page");
  assert.equal(
    summarizeSteps([doneSearch, doneSearch, donePage, donePage, failedPage, failedSearch]),
    "Ran 2 searches, read 2 pages",
  );
  assert.equal(summarizeSteps([failedSearch]), "Used tools");
  assert.equal(summarizeSteps([failedSearch, failedPage, failedOther]), "Used tools");
  assert.equal(
    summarizeSteps([
      failedSearch,
      { ...failedOther, name: "web_fetch" },
      doneSearch,
    ]),
    "Ran 1 search",
  );
  assert.equal(summarizeSteps([thinking]), "Thought it through");
  assert.equal(summarizeSteps([]), "Thought it through");
});

test("user prompts strip context headers, skip blanks, and errors flush turns", () => {
  const events: ActivityStreamEvent[] = [
    {
      seq: 1,
      ts_ms: 5,
      kind: "status",
      title: "User prompt",
      text: "[Attached Context Files (1)]\n- a.ts\n\nActual request",
    },
    {
      seq: 2,
      ts_ms: 6,
      kind: "status",
      title: "User prompt",
      text: "   ",
    },
    { seq: 3, ts_ms: 7, kind: "message", title: "Assistant message", text: "Before" },
    { seq: 4, ts_ms: 8, kind: "error", title: "Boom", text: "Something failed" },
    { seq: 5, ts_ms: 9, kind: "message", title: "Assistant message", text: "After" },
    { seq: 6, ts_ms: 10, kind: "stderr", title: "stderr", text: "noise" },
  ];
  const strip = (value: string): string => {
    const marker = value.indexOf("\n\n");
    return marker >= 0 ? value.slice(marker + 2).trim() : value.trim();
  };
  const log = mapEventsToThreadLog(events, {
    jobId: "j",
    isActive: false,
    status: "done",
    stripContextHeader: strip,
  });
  assert.deepEqual(
    log.map((entry) => entry.role),
    ["user", "assistant", "error", "assistant"],
  );
  const user = log[0];
  assert.equal(user.role, "user");
  if (user.role === "user") {
    assert.equal(user.text, "Actual request");
    assert.equal(user.id, "j:u-1");
    assert.equal(user.tsMs, 5);
  } else {
    assert.fail("expected user message");
  }
  const error = firstError(log);
  assert.equal(error.id, "j:e-4");
  assert.equal(error.text, "Something failed");
  assert.equal(error.seq, 4);
  const assistantMessages = log.filter(
    (entry): entry is AssistantLogEntry => entry.role === "assistant",
  );
  assert.equal(assistantMessages.length, 2);
  assert.equal(
    assistantMessages[0]?.message.parts[0]?.type === "text"
      ? assistantMessages[0].message.parts[0].text
      : "",
    "Before",
  );
  assert.equal(
    assistantMessages[1]?.message.parts[0]?.type === "text"
      ? assistantMessages[1].message.parts[0].text
      : "",
    "After",
  );

  const skipped = mapEventsToThreadLog(
    [{ seq: 1, ts_ms: 1, kind: "status", title: "User prompt", text: "   " }],
    { jobId: "j", isActive: false },
  );
  assert.equal(skipped.length, 0);
});

test("fallback final output and fallback errors fill only missing terminal content", () => {
  const toolsOnly = mapEventsToThreadLog(
    [
      { seq: 1, ts_ms: 10, kind: "tool_call", title: "Tool call: bash", text: '{"command":"ls"}' },
      { seq: 2, ts_ms: 20, kind: "tool_result", title: "Tool result: bash", text: "ok" },
    ],
    {
      jobId: "j",
      isActive: false,
      status: "done",
      fallbackFinalOutput: "Final answer",
    },
  );
  const parts = assistantParts(toolsOnly);
  assert.equal(parts.at(-1)?.type, "text");
  const finalPart = parts.at(-1);
  if (finalPart?.type === "text") {
    assert.equal(finalPart.text, "Final answer");
    assert.equal(finalPart.id, "j:p-final");
  } else {
    assert.fail("expected fallback text part");
  }

  const existing = mapEventsToThreadLog(
    [{ seq: 1, ts_ms: 1, kind: "message", title: "Assistant message", text: "Already here" }],
    {
      jobId: "j",
      isActive: false,
      status: "done",
      fallbackFinalOutput: "Already here",
    },
  );
  assert.equal(assistantParts(existing).length, 1);

  const active = mapEventsToThreadLog([], {
    jobId: "j",
    isActive: true,
    status: "running",
    fallbackFinalOutput: "Not yet",
    fallbackError: "Not yet",
  });
  assert.equal(active.length, 0);

  const errorOnly = mapEventsToThreadLog([], {
    jobId: "j",
    isActive: false,
    status: "error",
    fallbackError: "Job failed",
  });
  const jobError = firstError(errorOnly);
  assert.equal(jobError.id, "j:job-error");
  assert.equal(jobError.text, "Job failed");

  const existingError = mapEventsToThreadLog(
    [{ seq: 1, ts_ms: 1, kind: "error", title: "Event error", text: "Event error" }],
    {
      jobId: "j",
      isActive: false,
      status: "error",
      fallbackError: "Fallback error",
    },
  );
  assert.equal(existingError.filter((entry) => entry.role === "error").length, 1);
  assert.equal(firstError(existingError).id, "j:e-1");
});

test("standalone tool results and stderr handling keep the log quiet", () => {
  const standalone = mapEventsToThreadLog(
    [
      { seq: 1, ts_ms: 1, kind: "tool_result", title: "Tool result: web_fetch", text: "page" },
      { seq: 2, ts_ms: 2, kind: "tool_result", title: "", text: "" },
      { seq: 3, ts_ms: 3, kind: "stderr", title: "stderr", text: "benign warning" },
    ],
    { jobId: "j", isActive: false, status: "done" },
  );
  assert.equal(standalone.length, 1);
  assert.equal(standalone[0]?.role, "assistant");
  const tool = asTool(assistantParts(standalone)[0] as ActivityStep);
  assert.equal(tool.name, "web_fetch");
  assert.equal(tool.status, "done");
  assert.equal(tool.rawOutput, "page");
  assert.equal(tool.id, "j:p-1");
});
