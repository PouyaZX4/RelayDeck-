import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearAgyUsageCache, computeAgyUsage } from "../src/agy-usage.ts";

const MAIN_ID = "11111111-1111-4111-8111-111111111111";
const CHILD_ID = "22222222-2222-4222-8222-222222222222";
const GRANDCHILD_ID = "33333333-3333-4333-8333-333333333333";
const UNKNOWN_ID = "44444444-4444-4444-8444-444444444444";
const CONV_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONV_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function fixture(t: TestContext): { dir: string; brainDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, brainDir: path.join(dir, "brain") };
}

function transcriptPath(brainDir: string, id: string): string {
  return path.join(
    brainDir,
    id,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function writeTranscriptLines(
  brainDir: string,
  id: string,
  lines: readonly string[],
): string {
  const file = transcriptPath(brainDir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  fs.writeFileSync(file, body, "utf8");
  return file;
}

function writeTranscript(
  brainDir: string,
  id: string,
  records: readonly unknown[],
): string {
  return writeTranscriptLines(
    brainDir,
    id,
    records.map((record) => jsonLine(record)),
  );
}

function jsonLine(record: unknown): string {
  return JSON.stringify(record) ?? "null";
}

function userInput(
  content: string,
  created_at = "2026-01-01T00:00:00.000Z",
): Record<string, unknown> {
  return {
    step_index: 0,
    source: "USER",
    type: "USER_INPUT",
    status: "DONE",
    created_at,
    content,
  };
}

function plannerStep(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-01-01T00:00:01.000Z",
    content: "plan",
    model: "gemini-2.5-pro",
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    ...overrides,
  };
}

function genericStep(
  content: string,
  created_at = "2026-01-01T00:00:02.000Z",
): Record<string, unknown> {
  return {
    step_index: 2,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at,
    content,
  };
}

test("missing brain directory returns unavailable with zeroed totals", (t) => {
  clearAgyUsageCache();
  const { dir } = fixture(t);
  const result = computeAgyUsage({
    env: {},
    brainDir: path.join(dir, "does-not-exist"),
    now_ms: Date.parse("2026-01-02T00:00:00.000Z"),
  });
  assert.equal(result.available, false);
  assert.equal(result.brain_dir_found, false);
  assert.deepEqual(result.totals, {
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
  });
  assert.deepEqual(result.by_model, []);
  assert.deepEqual(result.conversations, []);
  assert.equal(result.has_active, false);
});

test("single main conversation parses title, token totals, by_model and skips malformed lines", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  const lines = [
    "",
    "{not valid json",
    jsonLine(
      userInput(
        "\n<USER_REQUEST>\n  Debug   login flow \nsecond line\n</USER_REQUEST>",
        "2026-01-01T00:00:00.000Z",
      ),
    ),
    jsonLine(
      plannerStep({
        created_at: "2026-01-01T00:01:00.000Z",
        model: "gemini-2.5-pro",
        input_tokens: 100,
        cache_read_tokens: 300,
        output_tokens: 50,
      }),
    ),
    "not json at all",
    jsonLine(
      plannerStep({
        created_at: "2026-01-01T00:02:00.000Z",
        model: "gemini-2.5-flash",
        input_tokens: 200,
        cache_read_tokens: 100,
        output_tokens: 25,
      }),
    ),
  ];
  writeTranscriptLines(brainDir, MAIN_ID, lines);

  const result = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: Date.parse("2026-01-02T00:00:00.000Z"),
  });
  assert.equal(result.available, true);
  assert.equal(result.brain_dir_found, true);
  assert.deepEqual(result.totals, {
    conversation_count: 1,
    subagent_count: 0,
    step_count: 2,
    input_tokens: 300,
    cache_read_tokens: 400,
    prompt_tokens: 700,
    output_tokens: 75,
    total_tokens: 775,
    cache_hit_pct: 57.1,
    latest_context_tokens: 300,
  });
  assert.equal(result.conversations.length, 1);
  const conversation = result.conversations[0]!;
  assert.equal(conversation.conversation_id, MAIN_ID);
  assert.equal(conversation.kind, "main");
  assert.equal(conversation.role, "Main Agent");
  assert.equal(conversation.parent_conversation_id, null);
  assert.equal(conversation.depth, 0);
  assert.equal(conversation.title, "Debug login flow");
  assert.equal(conversation.model, "gemini-2.5-pro");
  assert.deepEqual(conversation.models, [
    "gemini-2.5-pro",
    "gemini-2.5-flash",
  ]);
  assert.equal(conversation.step_count, 2);
  assert.equal(conversation.total_tokens, 775);
  assert.equal(conversation.cache_hit_pct, 57.1);
  assert.equal(conversation.latest_context_tokens, 300);
  assert.deepEqual(conversation.subagents, []);
  assert.equal(conversation.subtree_step_count, 2);
  assert.equal(conversation.subtree_input_tokens, 300);
  assert.equal(conversation.subtree_cache_read_tokens, 400);
  assert.equal(conversation.subtree_output_tokens, 75);
  assert.equal(conversation.subtree_prompt_tokens, 700);
  assert.equal(conversation.subtree_total_tokens, 775);

  assert.deepEqual(
    result.by_model.map((row) => row.model),
    ["gemini-2.5-pro", "gemini-2.5-flash"],
  );
  assert.deepEqual(result.by_model[0], {
    model: "gemini-2.5-pro",
    step_count: 1,
    conversation_count: 1,
    input_tokens: 100,
    cache_read_tokens: 300,
    prompt_tokens: 400,
    output_tokens: 50,
    total_tokens: 450,
    cache_hit_pct: 75,
  });
  assert.deepEqual(result.by_model[1], {
    model: "gemini-2.5-flash",
    step_count: 1,
    conversation_count: 1,
    input_tokens: 200,
    cache_read_tokens: 100,
    prompt_tokens: 300,
    output_tokens: 25,
    total_tokens: 325,
    cache_hit_pct: 33.3,
  });
});

test("subagent attribution links invoke_subagent results, nested depth and subtree totals", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  writeTranscript(brainDir, MAIN_ID, [
    userInput("Main task", "2026-02-01T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-02-01T00:00:01.000Z",
      model: "gemini-2.5-pro",
      input_tokens: 100,
      cache_read_tokens: 50,
      output_tokens: 10,
      content: "delegating",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: {
            Role: '"Codebase Researcher"',
            TypeName: '"codebase_researcher"',
          },
        },
      ],
    }),
    genericStep(
      `Ignored ${UNKNOWN_ID}; spawned ${CHILD_ID.toUpperCase()}`,
      "2026-02-01T00:00:05.000Z",
    ),
  ]);
  writeTranscript(brainDir, CHILD_ID, [
    userInput("Child task", "2026-02-01T00:00:03.000Z"),
    plannerStep({
      created_at: "2026-02-01T00:00:04.500Z",
      model: "gemini-2.5-pro",
      input_tokens: 40,
      cache_read_tokens: 10,
      output_tokens: 5,
      content: "nested delegation",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { role: "Nested Worker", type_name: "nested_type" },
        },
      ],
    }),
    genericStep(GRANDCHILD_ID, "2026-02-01T00:00:06.000Z"),
  ]);
  writeTranscript(brainDir, GRANDCHILD_ID, [
    plannerStep({
      created_at: "2026-02-01T00:00:07.000Z",
      model: "gemini-2.5-flash",
      input_tokens: 20,
      cache_read_tokens: 5,
      output_tokens: 2,
      content: "done",
    }),
  ]);

  const result = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: Date.parse("2026-02-02T00:00:00.000Z"),
  });
  assert.equal(result.available, true);
  assert.equal(result.conversations.length, 1);
  assert.deepEqual(result.totals, {
    conversation_count: 1,
    subagent_count: 2,
    step_count: 3,
    input_tokens: 160,
    cache_read_tokens: 65,
    prompt_tokens: 225,
    output_tokens: 17,
    total_tokens: 242,
    cache_hit_pct: 28.9,
    latest_context_tokens: 150,
  });

  const conversation = result.conversations[0]!;
  assert.equal(conversation.conversation_id, MAIN_ID);
  assert.equal(conversation.subtree_step_count, 3);
  assert.equal(conversation.subtree_input_tokens, 160);
  assert.equal(conversation.subtree_cache_read_tokens, 65);
  assert.equal(conversation.subtree_output_tokens, 17);
  assert.equal(conversation.subtree_prompt_tokens, 225);
  assert.equal(conversation.subtree_total_tokens, 242);
  assert.equal(conversation.latest_context_tokens, 150);

  assert.equal(conversation.subagents.length, 2);
  const child = conversation.subagents[0]!;
  assert.equal(child.conversation_id, CHILD_ID);
  assert.equal(child.parent_conversation_id, MAIN_ID);
  assert.equal(child.depth, 1);
  assert.equal(child.kind, "subagent");
  assert.equal(child.role, "Codebase Researcher");
  assert.equal(child.type_name, "codebase_researcher");
  assert.equal(child.title, "Child task");
  assert.equal(child.step_count, 1);
  assert.equal(child.input_tokens, 40);
  assert.equal(child.cache_read_tokens, 10);
  assert.equal(child.prompt_tokens, 50);
  assert.equal(child.output_tokens, 5);
  assert.equal(child.total_tokens, 55);
  assert.equal(child.cache_hit_pct, 20);
  assert.equal(child.latest_context_tokens, 50);

  const grandchild = conversation.subagents[1]!;
  assert.equal(grandchild.conversation_id, GRANDCHILD_ID);
  assert.equal(grandchild.parent_conversation_id, CHILD_ID);
  assert.equal(grandchild.depth, 2);
  assert.equal(grandchild.kind, "subagent");
  assert.equal(grandchild.role, "Nested Worker");
  assert.equal(grandchild.type_name, "nested_type");
  assert.equal(grandchild.step_count, 1);
  assert.equal(grandchild.model, "gemini-2.5-flash");
  assert.equal(grandchild.total_tokens, 27);
  assert.equal(grandchild.latest_context_tokens, 25);

  assert.deepEqual(
    result.by_model.map((row) => ({
      model: row.model,
      step_count: row.step_count,
      conversation_count: row.conversation_count,
      total_tokens: row.total_tokens,
    })),
    [
      {
        model: "gemini-2.5-pro",
        step_count: 2,
        conversation_count: 2,
        total_tokens: 215,
      },
      {
        model: "gemini-2.5-flash",
        step_count: 1,
        conversation_count: 1,
        total_tokens: 27,
      },
    ],
  );
});

test("time-range filtering applies per PLANNER_RESPONSE step", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  writeTranscript(brainDir, CONV_A, [
    userInput("Conversation A", "2026-01-05T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-01-01T00:00:00.000Z",
      input_tokens: 100,
      output_tokens: 10,
    }),
    plannerStep({
      created_at: "2026-01-09T12:00:00.000Z",
      input_tokens: 200,
      output_tokens: 20,
    }),
  ]);
  writeTranscript(brainDir, CONV_B, [
    userInput("Conversation B", "2026-01-02T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-01-03T00:00:00.000Z",
      input_tokens: 50,
      output_tokens: 5,
    }),
  ]);

  const now = Date.parse("2026-01-10T00:00:00.000Z");
  const all = computeAgyUsage({ env: {}, brainDir, range: "all", now_ms: now });
  assert.equal(all.totals.conversation_count, 2);
  assert.equal(all.totals.step_count, 3);
  assert.equal(all.totals.input_tokens, 350);
  assert.equal(all.totals.output_tokens, 35);
  assert.equal(all.totals.total_tokens, 385);
  assert.equal(all.totals.latest_context_tokens, 200);
  assert.deepEqual(
    all.conversations.map((row) => row.conversation_id),
    [CONV_A, CONV_B],
  );
  assert.equal(all.conversations[0]!.step_count, 2);

  const recent = computeAgyUsage({
    env: {},
    brainDir,
    range: "24h",
    now_ms: now,
  });
  assert.equal(recent.totals.conversation_count, 1);
  assert.equal(recent.totals.step_count, 1);
  assert.equal(recent.totals.input_tokens, 200);
  assert.equal(recent.totals.output_tokens, 20);
  assert.equal(recent.totals.total_tokens, 220);
  assert.equal(recent.totals.latest_context_tokens, 200);
  assert.equal(recent.conversations.length, 1);
  assert.equal(recent.conversations[0]!.conversation_id, CONV_A);
  assert.equal(recent.conversations[0]!.step_count, 1);
  assert.equal(recent.conversations[0]!.last_activity_ms, Date.parse("2026-01-09T12:00:00.000Z"));

  const filtered = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    conversation_id: CONV_B,
    now_ms: now,
  });
  assert.equal(filtered.conversations.length, 1);
  assert.equal(filtered.conversations[0]!.conversation_id, CONV_B);
  assert.equal(filtered.totals.total_tokens, 55);
  assert.equal(filtered.totals.latest_context_tokens, 50);
});

test("transcript cache invalidates when the file grows", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  const file = writeTranscript(brainDir, MAIN_ID, [
    userInput("Cache test"),
    plannerStep({ input_tokens: 10, output_tokens: 5 }),
  ]);
  const first = computeAgyUsage({ env: {}, brainDir });
  assert.equal(first.totals.step_count, 1);
  assert.equal(first.totals.input_tokens, 10);
  assert.equal(first.totals.total_tokens, 15);

  const cached = computeAgyUsage({ env: {}, brainDir });
  assert.equal(cached.totals.step_count, 1);
  assert.equal(cached.totals.total_tokens, 15);

  fs.appendFileSync(
    file,
    `${jsonLine(plannerStep({ input_tokens: 20, output_tokens: 5 }))}\n`,
    "utf8",
  );
  const updated = computeAgyUsage({ env: {}, brainDir });
  assert.equal(updated.totals.step_count, 2);
  assert.equal(updated.totals.input_tokens, 30);
  assert.equal(updated.totals.output_tokens, 10);
  assert.equal(updated.totals.total_tokens, 40);
});

test("cyclic subagent references still build one finite conversation tree", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  writeTranscript(brainDir, CONV_A, [
    userInput("Cycle A", "2026-03-01T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-03-01T00:00:01.000Z",
      input_tokens: 10,
      output_tokens: 1,
      content: "spawn B",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { Role: "Agent B", TypeName: "role_b" },
        },
      ],
    }),
    genericStep(CONV_B, "2026-03-01T00:00:02.000Z"),
  ]);
  writeTranscript(brainDir, CONV_B, [
    userInput("Cycle B", "2026-03-02T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-03-02T00:00:01.000Z",
      input_tokens: 20,
      output_tokens: 2,
      content: "spawn A",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { Role: "Agent A", TypeName: "role_a" },
        },
      ],
    }),
    genericStep(CONV_A, "2026-03-02T00:00:02.000Z"),
  ]);

  const result = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: Date.parse("2026-03-03T00:00:00.000Z"),
  });
  assert.equal(result.available, true);
  assert.equal(result.conversations.length, 1);
  assert.equal(result.totals.conversation_count, 1);
  assert.equal(result.totals.subagent_count, 1);
  assert.equal(result.totals.step_count, 2);
  assert.equal(result.totals.input_tokens, 30);
  assert.equal(result.totals.output_tokens, 3);
  assert.equal(result.totals.total_tokens, 33);

  const root = result.conversations[0]!;
  assert.equal(root.conversation_id, CONV_A);
  assert.equal(root.kind, "main");
  assert.equal(root.role, "Main Agent");
  assert.equal(root.parent_conversation_id, null);
  assert.equal(root.subagents.length, 1);
  const child = root.subagents[0]!;
  assert.equal(child.conversation_id, CONV_B);
  assert.equal(child.parent_conversation_id, CONV_A);
  assert.equal(child.depth, 1);
  assert.equal(child.role, "Agent B");
  assert.equal(child.type_name, "role_b");
});

test("latest_context_tokens uses the chronologically last step, not file order or earlier steps", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  writeTranscript(brainDir, MAIN_ID, [
    userInput("Context tracking", "2026-04-01T00:00:00.000Z"),
    plannerStep({
      step_index: 4,
      created_at: "2026-04-01T00:03:00.000Z",
      input_tokens: 300,
      cache_read_tokens: 700,
      output_tokens: 40,
    }),
    plannerStep({
      step_index: 1,
      created_at: "2026-04-01T00:01:00.000Z",
      input_tokens: 999,
      cache_read_tokens: 111,
      output_tokens: 1,
    }),
    plannerStep({
      step_index: 2,
      created_at: "2026-04-01T00:02:00.000Z",
      input_tokens: 50,
      cache_read_tokens: 25,
      output_tokens: 5,
    }),
  ]);

  const result = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: Date.parse("2026-04-02T00:00:00.000Z"),
  });
  assert.equal(result.totals.step_count, 3);
  assert.equal(result.totals.latest_context_tokens, 1000);
  const conversation = result.conversations[0]!;
  assert.equal(conversation.latest_context_tokens, 1000);
  assert.equal(conversation.last_activity_ms, Date.parse("2026-04-01T00:03:00.000Z"));
});

test("is_active, subtree_is_active and has_active flip with file mtime vs now_ms", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  const base = Date.parse("2026-05-01T12:00:00.000Z");
  const mainFile = writeTranscript(brainDir, MAIN_ID, [
    userInput("Active check", "2026-05-01T11:59:00.000Z"),
    plannerStep({
      created_at: "2026-05-01T11:59:01.000Z",
      input_tokens: 40,
      cache_read_tokens: 10,
      output_tokens: 5,
      content: "spawning",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { Role: "Watcher", TypeName: "watcher" },
        },
      ],
    }),
    genericStep(CHILD_ID, "2026-05-01T11:59:02.000Z"),
  ]);
  const childFile = writeTranscript(brainDir, CHILD_ID, [
    userInput("Child active check", "2026-05-01T11:59:03.000Z"),
    plannerStep({
      created_at: "2026-05-01T11:59:04.000Z",
      input_tokens: 20,
      cache_read_tokens: 5,
      output_tokens: 2,
      content: "child work",
    }),
  ]);
  const setMtime = (file: string, ms: number): number => {
    const date = new Date(ms);
    fs.utimesSync(file, date, date);
    return fs.statSync(file).mtimeMs;
  };
  const run = (now: number) =>
    computeAgyUsage({ env: {}, brainDir, range: "all", now_ms: now });

  // Both recently modified: active.
  setMtime(mainFile, base);
  setMtime(childFile, base);
  const bothActive = run(base + 5_000);
  const activeRow = bothActive.conversations[0]!;
  assert.equal(activeRow.is_active, true);
  assert.equal(activeRow.subagents[0]!.is_active, true);
  assert.equal(activeRow.subtree_is_active, true);
  assert.equal(bothActive.has_active, true);

  // Stale main, active child: subtree and result stay active.
  setMtime(mainFile, base - 60_000);
  setMtime(childFile, base);
  const childOnly = run(base + 5_000);
  const childOnlyRow = childOnly.conversations[0]!;
  assert.equal(childOnlyRow.is_active, false);
  assert.equal(childOnlyRow.subagents[0]!.is_active, true);
  assert.equal(childOnlyRow.subtree_is_active, true);
  assert.equal(childOnly.has_active, true);

  // Both stale: inactive everywhere.
  setMtime(mainFile, base - 60_000);
  setMtime(childFile, base - 60_000);
  const stale = run(base);
  const staleRow = stale.conversations[0]!;
  assert.equal(staleRow.is_active, false);
  assert.equal(staleRow.subagents[0]!.is_active, false);
  assert.equal(staleRow.subtree_is_active, false);
  assert.equal(stale.has_active, false);

  // Exact window boundaries around mtime.
  const mainMtime = setMtime(mainFile, base);
  setMtime(childFile, base - 60_000);
  const justInside = run(mainMtime + 14_999);
  assert.equal(justInside.conversations[0]!.is_active, true);
  const atLimit = run(mainMtime + 15_000);
  assert.equal(atLimit.conversations[0]!.is_active, false);
  const slightFuture = run(mainMtime - 5_000);
  assert.equal(slightFuture.conversations[0]!.is_active, true);
  const tooFuture = run(mainMtime - 5_001);
  assert.equal(tooFuture.conversations[0]!.is_active, false);
});

test("exact PLANNER_RESPONSE replays are deduplicated while retries are both counted", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  const exactReplay = plannerStep({
    step_index: 5,
    created_at: "2026-06-01T00:00:05.000Z",
    model: "gemini-helium-high",
    input_tokens: 100,
    cache_read_tokens: 200,
    output_tokens: 30,
  });
  const retryDifferentTimestamp = plannerStep({
    step_index: 5,
    created_at: "2026-06-01T00:00:06.000Z",
    model: "gemini-helium-high",
    input_tokens: 100,
    cache_read_tokens: 200,
    output_tokens: 30,
  });
  const retryDifferentTokens = plannerStep({
    step_index: 5,
    created_at: "2026-06-01T00:00:05.000Z",
    model: "gemini-helium-high",
    input_tokens: 120,
    cache_read_tokens: 200,
    output_tokens: 30,
  });
  writeTranscript(brainDir, MAIN_ID, [
    userInput("Replay test", "2026-06-01T00:00:00.000Z"),
    exactReplay,
    exactReplay,
    exactReplay,
    retryDifferentTimestamp,
    retryDifferentTokens,
  ]);

  const result = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: Date.parse("2026-06-02T00:00:00.000Z"),
  });
  assert.equal(result.totals.step_count, 3);
  assert.equal(result.totals.input_tokens, 320);
  assert.equal(result.totals.cache_read_tokens, 600);
  assert.equal(result.totals.output_tokens, 90);
  const conversation = result.conversations[0]!;
  assert.equal(conversation.step_count, 3);
  // Latest chronologically is the retry at 00:00:06 (context 100 + 200).
  assert.equal(conversation.latest_context_tokens, 300);
});

test("model_breakdown splits per-model usage within one conversation", (t) => {
  clearAgyUsageCache();
  const { brainDir } = fixture(t);
  writeTranscript(brainDir, MAIN_ID, [
    userInput("Model roles", "2026-07-01T00:00:00.000Z"),
    plannerStep({
      step_index: 1,
      created_at: "2026-07-01T00:00:01.000Z",
      model: "gemini-helium-medium",
      input_tokens: 100,
      cache_read_tokens: 50,
      output_tokens: 20,
    }),
    plannerStep({
      step_index: 2,
      created_at: "2026-07-01T00:00:02.000Z",
      model: "gemini-helium-high",
      input_tokens: 200,
      cache_read_tokens: 300,
      output_tokens: 40,
    }),
    plannerStep({
      step_index: 3,
      created_at: "2026-07-01T00:00:03.000Z",
      model: "gemini-helium-high",
      input_tokens: 50,
      cache_read_tokens: 100,
      output_tokens: 10,
    }),
  ]);

  const result = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: Date.parse("2026-07-02T00:00:00.000Z"),
  });
  const conversation = result.conversations[0]!;
  assert.equal(conversation.step_count, 3);
  assert.equal(conversation.model, "gemini-helium-high");
  assert.deepEqual(conversation.model_breakdown, [
    {
      model: "gemini-helium-high",
      step_count: 2,
      input_tokens: 250,
      cache_read_tokens: 400,
      output_tokens: 50,
      prompt_tokens: 650,
      total_tokens: 700,
      cache_hit_pct: 61.5,
    },
    {
      model: "gemini-helium-medium",
      step_count: 1,
      input_tokens: 100,
      cache_read_tokens: 50,
      output_tokens: 20,
      prompt_tokens: 150,
      total_tokens: 170,
      cache_hit_pct: 33.3,
    },
  ]);
});

test("referenced brain UUIDs without invoke_subagent do not steal main conversations", (t) => {
  clearAgyUsageCache();
  const { brainDir: mentionBrainDir } = fixture(t);
  writeTranscript(mentionBrainDir, CONV_A, [
    userInput("Mention B", "2026-08-01T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-08-01T00:00:01.000Z",
      input_tokens: 10,
      output_tokens: 1,
    }),
    genericStep(
      `CheckTasks output: ${CONV_B}`,
      "2026-08-01T00:00:02.000Z",
    ),
  ]);
  writeTranscript(mentionBrainDir, CONV_B, [
    userInput("Independent B", "2026-08-01T00:00:03.000Z"),
    plannerStep({
      created_at: "2026-08-01T00:00:04.000Z",
      input_tokens: 10,
      output_tokens: 2,
    }),
  ]);

  const mentioned = computeAgyUsage({
    env: {},
    brainDir: mentionBrainDir,
    range: "all",
    now_ms: Date.parse("2026-08-02T00:00:00.000Z"),
  });
  assert.equal(mentioned.totals.conversation_count, 2);
  assert.equal(mentioned.totals.subagent_count, 0);
  assert.equal(mentioned.conversations.length, 2);
  assert.deepEqual(
    mentioned.conversations.map((row) => row.conversation_id).sort(),
    [CONV_A, CONV_B],
  );
  for (const conversation of mentioned.conversations) {
    assert.equal(conversation.kind, "main");
    assert.equal(conversation.parent_conversation_id, null);
    assert.deepEqual(conversation.subagents, []);
  }

  clearAgyUsageCache();
  const { brainDir: pairedBrainDir } = fixture(t);
  writeTranscript(pairedBrainDir, CONV_A, [
    userInput("Spawn paired child", "2026-08-01T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-08-01T00:00:01.000Z",
      content: "spawning",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { Role: "Paired Child", TypeName: "paired_child" },
        },
      ],
    }),
    genericStep(CONV_B, "2026-08-01T00:00:02.000Z"),
    genericStep(CONV_C, "2026-08-01T00:00:03.000Z"),
  ]);
  writeTranscript(pairedBrainDir, CONV_B, [
    userInput("Paired child", "2026-08-01T00:00:04.000Z"),
    plannerStep({
      created_at: "2026-08-01T00:00:05.000Z",
      input_tokens: 5,
      output_tokens: 1,
    }),
  ]);
  writeTranscript(pairedBrainDir, CONV_C, [
    userInput("Independent C", "2026-08-01T00:00:06.000Z"),
    plannerStep({
      created_at: "2026-08-01T00:00:07.000Z",
      input_tokens: 5,
      output_tokens: 1,
    }),
  ]);

  const paired = computeAgyUsage({
    env: {},
    brainDir: pairedBrainDir,
    range: "all",
    now_ms: Date.parse("2026-08-02T00:00:00.000Z"),
  });
  assert.equal(paired.totals.conversation_count, 2);
  assert.equal(paired.totals.subagent_count, 1);
  assert.deepEqual(
    paired.conversations.map((row) => row.conversation_id).sort(),
    [CONV_A, CONV_C],
  );
  const parent = paired.conversations.find(
    (row) => row.conversation_id === CONV_A,
  );
  assert.ok(parent);
  assert.equal(parent.subagents.length, 1);
  assert.equal(parent.subagents[0]!.conversation_id, CONV_B);
  assert.equal(parent.subagents[0]!.role, "Paired Child");
  const unrelated = paired.conversations.find(
    (row) => row.conversation_id === CONV_C,
  );
  assert.ok(unrelated);
  assert.equal(unrelated.kind, "main");
  assert.equal(unrelated.parent_conversation_id, null);
  assert.deepEqual(unrelated.subagents, []);
});

test("annotation title overrides transcript title and invalidates on update", (t) => {
  clearAgyUsageCache();
  const { dir, brainDir } = fixture(t);
  writeTranscript(brainDir, MAIN_ID, [
    userInput("Original prompt title", "2026-09-01T00:00:00.000Z"),
    plannerStep({
      created_at: "2026-09-01T00:00:01.000Z",
      input_tokens: 10,
      output_tokens: 1,
    }),
  ]);
  const annotationsDir = path.join(dir, "annotations");
  fs.mkdirSync(annotationsDir, { recursive: true });
  const annotationFile = path.join(annotationsDir, `${MAIN_ID}.pbtxt`);
  const now = Date.parse("2026-09-02T00:00:00.000Z");

  fs.writeFileSync(
    annotationFile,
    'title:"Dev.To_AI"  last_user_view_time:{seconds:1}\n',
    "utf8",
  );
  const first = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: now,
  });
  assert.equal(first.conversations.length, 1);
  assert.equal(first.conversations[0]!.title, "Dev.To_AI");

  fs.writeFileSync(
    annotationFile,
    'title:"Renamed \\"Chat\\""  last_user_view_time:{seconds:2}\n',
    "utf8",
  );
  const renamed = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: now,
  });
  assert.equal(renamed.conversations.length, 1);
  assert.equal(renamed.conversations[0]!.title, 'Renamed "Chat"');

  fs.writeFileSync(
    annotationFile,
    'subtitle:"Not The Title"  last_user_view_time:{seconds:3}\n',
    "utf8",
  );
  const withoutTitle = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: now,
  });
  assert.equal(withoutTitle.conversations.length, 1);
  assert.equal(
    withoutTitle.conversations[0]!.title,
    "Original prompt title",
  );

  fs.rmSync(annotationFile);
  const missing = computeAgyUsage({
    env: {},
    brainDir,
    range: "all",
    now_ms: now,
  });
  assert.equal(missing.conversations.length, 1);
  assert.equal(missing.conversations[0]!.title, "Original prompt title");
});
