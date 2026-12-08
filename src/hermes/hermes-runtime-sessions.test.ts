import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildHermesAssistantDeltaPayload,
  buildHermesRuntimeContextHint,
  isDuplicateHermesCronJob,
  isHermesSlashCommandMessage,
  parseHermesToolLogLine,
  parseHermesSkillsList,
  parseHermesSessionUsageSnapshot,
  parseHermesStatusSnapshot,
  readHermesStatusSnapshotAsync,
  selectHermesSessionForCompletedChat,
  stripHermesSecurityReviewNotices,
  stripHermesSessionResumeNotices,
  runHermesChat,
  runHermesChatHistory,
  handleHermesCommand,
} from "./hermes-runtime.js";
import {
  resolveHermesSessionIdFromParams,
  runHermesSessionExport,
} from "./runtime/hermes-runtime-sessions.js";
import {
  hermesModelListResultFromPayload,
  modelItemsFromHermesModelOptionsPayload,
} from "./runtime/hermes-runtime-models.js";
import {
  getMappedHermesSessionId,
  listStoredHermesSessions,
  mergeLiveHermesSessionsWithStoredAliases,
  parseHermesSessionsList,
  rememberHermesSession,
} from "./hermes-session-store.js";
import {
  readHermesContextLimitFromModelsDevCacheRecord,
} from "./runtime/hermes-runtime-usage.js";

import {
  restoreEnv,
  writeMutableHistoryHermesBin,
  writePagedHistoryHermesBin,
  writeFakeHermesBin,
  writeTimeoutDeniedHermesBin,
  writeAbortPartialHermesBin,
  writeSlowPartialHermesBin,
  waitForFile,
  writeHistoryCompletingHermesBin,
  writeHermesStateDb,
  writeStateDbHistoryCompletingHermesBin,
  writeStaleHistoryHermesBin,
  writeRepeatedUserStaleHistoryHermesBin,
  writeConcurrentDetectingHermesBin,
  writeResumeMetadataHermesBin,
  writeHistoryHermesBin,
  writeUntimedHistoryHermesBin,
} from "./hermes-runtime-test-support.js";

test("parseHermesSkillsList enriches rows from SKILL.md frontmatter", () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-skills-"));
  const previousSkillsDir = process.env.HERMES_SKILLS_DIR;
  process.env.HERMES_SKILLS_DIR = root;
  try {
    const skillDir = join(root, "productivity", "airtable");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), [
      "---",
      "name: airtable",
      "description: Airtable REST API via curl. Records CRUD, filters, upserts.",
      "version: 1.1.0",
      "author: community",
      "platforms: [linux, macos, windows]",
      "prerequisites:",
      "  env_vars: [AIRTABLE_API_KEY]",
      "  commands: [curl]",
      "metadata:",
      "  hermes:",
      "    homepage: https://airtable.com/developers/web/api/introduction",
      "---",
      "",
    ].join("\n"));

    const skills = parseHermesSkillsList([
      "┏━━━━━━━━━━┳━━━━━━━━━━━━━━┳━━━━━━━━━┳━━━━━━━━━┳━━━━━━━━━┓",
      "┃ Name     ┃ Category     ┃ Source  ┃ Trust   ┃ Status  ┃",
      "┡━━━━━━━━━━╇━━━━━━━━━━━━━━╇━━━━━━━━━╇━━━━━━━━━╇━━━━━━━━━┩",
      "│ airtable │ productivity │ builtin │ builtin │ enabled │",
    ].join("\n"));

    assert.equal(skills.length, 1);
    assert.equal(skills[0]?.skillKey, "airtable");
    assert.equal(skills[0]?.description, "Airtable REST API via curl. Records CRUD, filters, upserts.");
    assert.equal(skills[0]?.homepage, "https://airtable.com/developers/web/api/introduction");
    assert.deepEqual((skills[0]?.requirements as { bins?: string[]; env?: string[] })?.bins, ["curl"]);
    assert.deepEqual((skills[0]?.requirements as { bins?: string[]; env?: string[] })?.env, ["AIRTABLE_API_KEY"]);
  } finally {
    if (previousSkillsDir === undefined) {
      delete process.env.HERMES_SKILLS_DIR;
    } else {
      process.env.HERMES_SKILLS_DIR = previousSkillsDir;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseHermesSessionsList normalizes Hermes table output", () => {
  const now = new Date("2026-05-19T01:40:00.000Z");
  const items = parseHermesSessionsList(
    [
      "Title                            Preview                                  Last Active   ID",
      "──────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "询问当前模型信息                         你好，你现在用的是什么模型                            19m ago       20260519_011955_df243a",
      "—                                请只回复 OK                                  just now      20260519_010900_de2de9",
    ].join("\n"),
    now,
  );

  assert.equal(items.length, 2);
  assert.equal(items[0]?.sessionKey, "hermes:20260519_011955_df243a");
  assert.equal(items[0]?.displayName, "询问当前模型信息");
  assert.equal(items[0]?.label, "你好，你现在用的是什么模型");
  assert.equal(items[0]?.lastActivityAt, "2026-05-19T01:21:00.000Z");
  assert.equal(items[1]?.displayName, "请只回复 OK");
  assert.equal(items[1]?.lastActivityAt, now.toISOString());
});

test("mergeLiveHermesSessionsWithStoredAliases keeps one row per live Hermes session", () => {
  const live = [
    {
      sessionKey: "hermes:20260519_015943_72d864",
      hermesSessionId: "20260519_015943_72d864",
      displayName: "移动端附件",
      lastActivityAt: "2026-05-19T02:00:00.000Z",
      kind: "hermes" as const,
    },
    {
      sessionKey: "hermes:20260519_095114_3c5672",
      hermesSessionId: "20260519_095114_3c5672",
      displayName: "模型信息",
      lastActivityAt: "2026-05-19T03:00:00.000Z",
      kind: "hermes" as const,
    },
  ];
  const stored = [
    {
      sessionKey: "smoke-mpbidw6c",
      hermesSessionId: "20260519_015943_72d864",
      displayName: "旧 smoke 别名",
      kind: "hermes" as const,
    },
    {
      sessionKey: "hermes:20260519_015943_72d864",
      hermesSessionId: "20260519_015943_72d864",
      displayName: "旧 canonical 别名",
      kind: "hermes" as const,
    },
    {
      sessionKey: "deleted-alias",
      hermesSessionId: "20260519_020359_903cc6",
      displayName: "已删除会话",
      kind: "hermes" as const,
    },
    {
      sessionKey: "main",
      hermesSessionId: "20260519_095114_3c5672",
      displayName: "旧 main 别名",
      kind: "hermes" as const,
    },
  ];

  const merged = mergeLiveHermesSessionsWithStoredAliases(live, stored);

  assert.deepEqual(merged.map((item) => item.sessionKey), ["main", "smoke-mpbidw6c"]);
  assert.deepEqual(merged.map((item) => item.hermesSessionId), [
    "20260519_095114_3c5672",
    "20260519_015943_72d864",
  ]);
});

test("Hermes session store quarantines corrupt JSON and recovers empty", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-session-store-corrupt-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  try {
    const storePath = join(root, "sessions.json");
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    writeFileSync(storePath, '{"version":1,"sessions":{}}\ntrailing-garbage', "utf8");

    assert.deepEqual(await listStoredHermesSessions(), []);
    const quarantined = readdirSync(root).filter((name) => name.startsWith("sessions.json.corrupt-"));
    assert.equal(quarantined.length, 1);
    assert.equal(readFileSync(join(root, quarantined[0]!), "utf8").includes("trailing-garbage"), true);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hermes session store serializes concurrent writes into valid JSON", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-session-store-concurrent-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  try {
    const storePath = join(root, "sessions.json");
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;

    await Promise.all(Array.from({ length: 16 }, async (_, index) => {
      await rememberHermesSession(`session-${index}`, {
        sessionKey: `session-${index}`,
        hermesSessionId: `20260528_1800${String(index).padStart(2, "0")}_abcd${index}`,
        displayName: `Session ${index}`,
        kind: "hermes",
      });
    }));

    const parsed = JSON.parse(readFileSync(storePath, "utf8")) as { sessions?: Record<string, unknown> };
    assert.equal(Object.keys(parsed.sessions ?? {}).length, 16);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat forgets stale mapped sessions and does not guess a returned session owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-stale-resume-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeFakeHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "missing",
      displayName: "Missing",
      kind: "hermes",
    });

    const result = await runHermesChat({ sessionKey: "main", message: "hello" });

    assert.equal(result.output, "fresh reply");
    const stored = await listStoredHermesSessions();
    assert.equal(stored[0], undefined);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat bypasses interactive command approvals for mobile bridge queries", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-mobile-yolo-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeFakeHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const result = await runHermesChat({ sessionKey: "main", message: "hello" });

    assert.equal(result.output, "fresh reply");
    const args = readFileSync(`${binPath}.args`, "utf8").trim().split(/\n/);
    assert.equal(args[0], "chat");
    assert.equal(args.includes("--cli"), true);
    assert.equal(args.includes("--tui"), false);
    assert.equal(args.includes("--quiet"), true);
    assert.equal(args.includes("--source"), true);
    assert.equal(args.includes("cli"), true);
    assert.equal(args.includes("--yolo"), true);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat uses the host-local Hermes runtime when local mode is explicit", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-local-runtime-mode-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousRuntimeMode = process.env.CLAWCONNECT_HERMES_RUNTIME_MODE;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeFakeHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.CLAWCONNECT_HERMES_RUNTIME_MODE = "local";
    process.env.CLAWCONNECT_HERMES_API_URL = "http://127.0.0.1:1";
    process.env.CLAWCONNECT_HERMES_API_KEY = "api-must-not-be-used";

    const result = await runHermesChat({ sessionKey: "main", message: "hello local" });

    assert.equal(result.output, "fresh reply");
    const args = readFileSync(`${binPath}.args`, "utf8").trim().split(/\n/);
    assert.equal(args[0], "chat");
    assert.equal(args.includes("--cli"), true);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("CLAWCONNECT_HERMES_RUNTIME_MODE", previousRuntimeMode);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat uses the Hermes API server stream instead of spawning the CLI when configured", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-api-server-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const cliCalledPath = join(root, "cli-called");
  const apiRequests: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body: string }> = [];
  const hermesSessionId = "api_session_0701";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      apiRequests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/sessions") {
        assert.equal(req.headers.authorization, "Bearer test-api-key");
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ session: { id: hermesSessionId, title: "mobile-main" } }));
        return;
      }
      if (req.method === "POST" && req.url === `/api/sessions/${hermesSessionId}/chat/stream`) {
        assert.equal(req.headers.authorization, "Bearer test-api-key");
        assert.equal(req.headers["x-hermes-session-key"], "mobile-main");
        const parsed = JSON.parse(body) as { message?: string; instructions?: string };
        assert.match(parsed.message ?? "", /^hello api/);
        assert.doesNotMatch(parsed.message ?? "", /\[ClawConnect mobile bridge]/);
        assert.doesNotMatch(parsed.message ?? "", /\[Hermes runtime context]/);
        assert.match(parsed.message ?? "", /\[ClawConnect mobile turn]/);
        assert.match(parsed.message ?? "", /sourceRunId: run-api/);
        assert.match(parsed.message ?? "", /sessionKey: mobile-main/);
        assert.match(parsed.instructions ?? "", /\[ClawConnect mobile bridge]/);
        assert.match(parsed.instructions ?? "", /\[Hermes runtime context]/);
        assert.match(parsed.instructions ?? "", /model=gpt-5\.5, provider=openai-codex/);
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("event: run.started\n");
        res.write(`data: ${JSON.stringify({ run_id: "run-api", session_id: hermesSessionId })}\n\n`);
        res.write("event: assistant.delta\n");
        res.write(`data: ${JSON.stringify({ delta: "api " })}\n\n`);
        res.write("event: assistant.delta\n");
        res.write(`data: ${JSON.stringify({ delta: "reply" })}\n\n`);
        res.write("event: tool.progress\n");
        res.write(`data: ${JSON.stringify({ tool_name: "_thinking", delta: "private reasoning" })}\n\n`);
        res.write("event: tool.started\n");
        res.write(`data: ${JSON.stringify({ tool_call_id: "call-api-weather", tool_name: "weather", preview: "Fuzhou" })}\n\n`);
        res.write("event: tool.progress\n");
        res.write(`data: ${JSON.stringify({ tool_call_id: "call-api-weather", tool_name: "weather", delta: "fetching" })}\n\n`);
        res.write("event: tool.completed\n");
        res.write(`data: ${JSON.stringify({ tool_call_id: "call-api-weather", tool_name: "weather" })}\n\n`);
        res.write("event: tool.started\n");
        res.write(`data: ${JSON.stringify({ tool_name: "legacy_terminal", preview: "cleanup on run terminal" })}\n\n`);
        res.write("event: assistant.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, content: "api reply" })}\n\n`);
        res.write("event: run.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } })}\n\n`);
        res.write("event: done\n");
        res.write("data: {}\n\n");
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes-should-not-run");
    writeFileSync(binPath, [
      "#!/bin/sh",
      "if [ \"$1\" = \"skills\" ] && [ \"$2\" = \"list\" ]; then exit 0; fi",
      "if [ \"$1\" = \"status\" ]; then",
      "  printf '%s\\n' 'Hermes CLI Status'",
      "  printf '%s\\n' '  Model:        gpt-5.5'",
      "  printf '%s\\n' '  Provider:     openai-codex'",
      "  exit 0",
      "fi",
      `printf '%s\\n' "$@" > '${cliCalledPath.replace(/'/g, "'\\''")}'`,
      "exit 2",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");
    const publishedEvents: unknown[] = [];
    await readHermesStatusSnapshotAsync();

    const result = await runHermesChat(
      { sessionKey: "mobile-main", message: "hello api" },
      { requestId: "run-api", gatewayId: "gw-hermes", publishEvent: (event) => publishedEvents.push(event) },
    );

    assert.equal(result.output, "api reply");
    assert.equal(result.sessionKey, "mobile-main");
    assert.equal(result.usage?.hermesSessionId, hermesSessionId);
    assert.equal(result.usage?.contextUsage, 3);
    assert.equal(existsSync(cliCalledPath), false);
    assert.equal(apiRequests.some((request) => request.url === "/api/sessions"), true);
    assert.equal(apiRequests.some((request) => request.url === `/api/sessions/${hermesSessionId}/chat/stream`), true);
    assert.equal(JSON.stringify(publishedEvents).includes("api "), true);
    assert.deepEqual(assistantTimelineDeltaTexts(publishedEvents), ["api reply"]);
    const toolEvents = toolTimelineEvents(publishedEvents);
    assert.deepEqual(
      toolEvents.map((event) => [event.toolInvocationId, event.messageId, event.toolState]),
      [
        ["call-api-weather", "tool-call-api-weather", "streaming_output"],
        ["call-api-weather", "tool-call-api-weather", "streaming_output"],
        ["call-api-weather", "tool-call-api-weather", "success"],
        ["run-api:hermes-api-tool-1", "tool-run-api:hermes-api-tool-1", "streaming_output"],
        ["run-api:hermes-api-tool-1", "tool-run-api:hermes-api-tool-1", "success"],
      ],
    );
    const firstAssistantDeltaIndex = publishedEvents.findIndex((event) => (
      JSON.stringify(event).includes('"eventType":"message.part.delta"')
    ));
    const firstToolEventIndex = publishedEvents.findIndex((event) => (
      JSON.stringify(event).includes('"eventType":"tool.invocation.updated"')
    ));
    assert.ok(firstAssistantDeltaIndex >= 0);
    assert.ok(firstToolEventIndex > firstAssistantDeltaIndex);
    assert.equal(JSON.stringify(toolEvents).includes("_thinking"), false);
    const stored = await listStoredHermesSessions();
    assert.equal(stored[0]?.sessionKey, "mobile-main");
    assert.equal(stored[0]?.hermesSessionId, hermesSessionId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat preserves the mapped Hermes API session after abort", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-api-abort-session-preserve-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousRuntimeMode = process.env.CLAWCONNECT_HERMES_RUNTIME_MODE;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const hermesSessionId = "api_abort_existing";
  let markStreamStarted: (() => void) | undefined;
  const streamStarted = new Promise<void>((resolve) => {
    markStreamStarted = resolve;
  });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.method === "POST" && req.url === `/api/sessions/${hermesSessionId}/chat/stream`) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: run.started\n");
      res.write(`data: ${JSON.stringify({ run_id: "api-abort-run", session_id: hermesSessionId })}\n\n`);
      markStreamStarted?.();
      return;
    }
    res.writeHead(404).end();
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = join(root, "sessions.json");
    delete process.env.HERMES_BIN;
    process.env.CLAWCONNECT_HERMES_RUNTIME_MODE = "api";
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId,
      displayName: "existing API session",
      kind: "hermes",
    });

    const controller = new AbortController();
    const chatPromise = runHermesChat(
      { sessionKey: "main", message: "abort api" },
      { requestId: "api-abort-run", abortSignal: controller.signal },
    );
    await streamStarted;
    controller.abort();

    await assert.rejects(() => chatPromise, /hermes_chat_aborted/);
    assert.equal(await getMappedHermesSessionId("main"), hermesSessionId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("CLAWCONNECT_HERMES_RUNTIME_MODE", previousRuntimeMode);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat recovers the unique existing API session after a title conflict", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-api-title-conflict-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const hermesSessionId = "api_existing_main";
  const requests: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/sessions") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Title 'main' is already in use" } }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/sessions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          object: "list",
          data: [{ id: hermesSessionId, source: "api_server", title: "main" }],
        }));
        return;
      }
      if (req.method === "POST" && req.url === `/api/sessions/${hermesSessionId}/chat/stream`) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: assistant.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, content: "MIMO_OK" })}\n\n`);
        res.write("event: done\n");
        res.write("data: {}\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = join(root, "sessions.json");
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");

    const result = await runHermesChat({ sessionKey: "main", message: "hello" });

    assert.equal(result.output, "MIMO_OK");
    assert.deepEqual(requests.slice(0, 4), [
      "GET /health",
      "POST /api/sessions",
      "GET /api/sessions",
      `POST /api/sessions/${hermesSessionId}/chat/stream`,
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat recovers empty Hermes API final output from state DB history", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-api-empty-final-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const cliCalledPath = join(root, "cli-called");
  const hermesSessionId = "api_empty_final_0701";
  const dbPath = writeHermesStateDb(root);

  const seedCompletedTurn = (userContent: string): void => {
    const script = String.raw`
import sqlite3
import sys
db_path, session_id, user_content = sys.argv[1:4]
conn = sqlite3.connect(db_path)
conn.execute("INSERT OR REPLACE INTO sessions (id, source, model, started_at, title, message_count) VALUES (?, 'api', 'gpt-5.5', 1780000000.0, 'API empty final', 2)", (session_id,))
conn.execute("DELETE FROM messages WHERE session_id = ?", (session_id,))
conn.execute("INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, 'user', ?, 1780000001.0, 1)", (session_id, user_content))
conn.execute("INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, 'assistant', 'state-db api reply', 1780000002.0, 1)", (session_id,))
conn.commit()
conn.close()
`;
    execFileSync("python3", ["-c", script, dbPath, hermesSessionId, userContent], { stdio: "pipe" });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/sessions") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ session: { id: hermesSessionId, title: "mobile-empty-final" } }));
        return;
      }
      if (req.method === "POST" && req.url === `/api/sessions/${hermesSessionId}/chat/stream`) {
        const parsed = JSON.parse(body) as { message?: string };
        seedCompletedTurn(parsed.message ?? "");
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("event: assistant.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, content: "" })}\n\n`);
        res.write("event: run.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, output: "" })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes-should-not-run");
    writeFileSync(binPath, [
      "#!/bin/sh",
      "if [ \"$1\" = \"skills\" ] && [ \"$2\" = \"list\" ]; then exit 0; fi",
      "if [ \"$1\" = \"status\" ]; then exit 0; fi",
      `printf '%s\\n' "$@" > '${cliCalledPath.replace(/'/g, "'\\''")}'`,
      "exit 2",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = dbPath;

    const result = await runHermesChat(
      { sessionKey: "mobile-empty-final", message: "hello empty api" },
      { requestId: "run-empty-api", gatewayId: "gw-hermes", publishEvent: () => undefined },
    );

    assert.equal(result.output, "state-db api reply");
    assert.equal(result.sessionKey, "mobile-empty-final");
    assert.equal(result.usage?.hermesSessionId, hermesSessionId);
    assert.equal(existsSync(cliCalledPath), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat streams file-transfer-capable mobile turns through the API when the terminal toolset is enabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-api-skills-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousPython = process.env.HERMES_PYTHON;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const cliCalledPath = join(root, "cli-called");
  const apiBodies: unknown[] = [];
  const hermesSessionId = "api_session_with_skill_0701";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/toolsets") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          object: "list",
          platform: "api_server",
          data: [
            { name: "terminal", enabled: true, tools: ["terminal"] },
          ],
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/sessions") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ session: { id: hermesSessionId, title: "mobile-main" } }));
        return;
      }
      if (req.method === "POST" && req.url === `/api/sessions/${hermesSessionId}/chat/stream`) {
        const parsed = JSON.parse(body) as { message?: string; instructions?: string };
        apiBodies.push(parsed);
        assert.match(parsed.message ?? "", /^send image file to phone with skill/);
        assert.match(parsed.instructions ?? "", /FILE_TRANSFER_PROMPT/);
        assert.match(parsed.instructions ?? "", /\[ClawConnect mobile bridge]/);
        assert.doesNotMatch(parsed.message ?? "", /\[ClawConnect mobile bridge]/);
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("event: assistant.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, content: "skill api reply" })}\n\n`);
        res.write("event: run.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, usage: { input_tokens: 4 } })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes-skills-list");
    writeFileSync(binPath, [
      "#!/bin/sh",
      "if [ \"$1\" = \"skills\" ] && [ \"$2\" = \"list\" ]; then",
      "  printf '%s\\n' '│ file-transfer │ productivity │ local │ local │ enabled │'",
      "  exit 0",
      "fi",
      "if [ \"$1\" = \"chat\" ]; then",
      `  printf '%s\\n' "$@" > '${cliCalledPath.replace(/'/g, "'\\''")}'`,
      "  printf '%s\\n' '请选择要发送的图片'",
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    const pythonPath = join(root, "fake-python");
    writeFileSync(pythonPath, [
      "#!/bin/sh",
      "printf '%s\\n' '{\"prompt\":\"FILE_TRANSFER_PROMPT\",\"loaded\":[\"file-transfer\"],\"missing\":[]}'",
      "",
    ].join("\n"), "utf8");
    chmodSync(pythonPath, 0o755);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.HERMES_PYTHON = pythonPath;
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");

    const result = await runHermesChat(
      { sessionKey: "mobile-main", message: "send image file to phone with skill" },
      { requestId: "run-api-skill", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli" },
    );

    // 文件传输能力不再把整轮推到无增量的 CLI：API 健康且 terminal toolset 可用时走 API 流式，
    // file-transfer 技能提示随 instructions 下发，CLI 不被调用。
    assert.equal(result.output, "skill api reply");
    assert.equal(apiBodies.length, 1);
    assert.equal(existsSync(cliCalledPath), false);
    // 新会话在 API 会话创建后即登记映射，首轮进行中的 history 也能定位到该 Hermes 会话。
    const storedSessions = JSON.parse(readFileSync(storePath, "utf8")) as unknown;
    assert.match(JSON.stringify(storedSessions), new RegExp(hermesSessionId));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("HERMES_PYTHON", previousPython);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat falls back to the CLI path for file-transfer-capable mobile sends when the API cannot confirm the terminal toolset", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-file-transfer-cli-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousPython = process.env.HERMES_PYTHON;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const chatArgsPath = join(root, "chat-args.json");
  const chatQueryPath = join(root, "chat-query.txt");
  const apiChatCalls: string[] = [];
  const hermesSessionId = "api_session_file_transfer_0701";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/sessions") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ session: { id: hermesSessionId, title: "main" } }));
        return;
      }
      if (req.method === "POST" && req.url === `/api/sessions/${hermesSessionId}/chat/stream`) {
        apiChatCalls.push(req.url);
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("event: assistant.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, content: "当前这轮没有可用的直接终端/命令工具" })}\n\n`);
        res.write("event: run.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes-file-transfer-cli");
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'skills' && args[1] === 'list') {",
      "  console.log('│ file-transfer │ productivity │ local │ local │ enabled │');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'list') {",
      "  console.log('Title                            Preview          Last Active   ID');",
      "  console.log('File transfer                    发送完成           just now      20260706_093100_filetx');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'export') {",
      "  console.log(JSON.stringify({ sessionId: '20260706_093100_filetx', messages: [] }));",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'status') { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  fs.writeFileSync(${JSON.stringify(chatArgsPath)}, JSON.stringify(args));`,
      "  const query = args[args.indexOf('--query') + 1] || '';",
      `  fs.writeFileSync(${JSON.stringify(chatQueryPath)}, query);`,
      "  console.log('发送完成');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    const pythonPath = join(root, "fake-python");
    writeFileSync(pythonPath, [
      "#!/bin/sh",
      "printf '%s\\n' '{\"prompt\":\"FILE_TRANSFER_PROMPT\",\"loaded\":[\"file-transfer\"],\"missing\":[]}'",
      "",
    ].join("\n"), "utf8");
    chmodSync(pythonPath, 0o755);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.HERMES_PYTHON = pythonPath;
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");

    const result = await runHermesChat(
      { sessionKey: "main", message: "把桌面的微信图片发过来" },
      { requestId: "run-file-transfer-cli", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli" },
    );
    assert.doesNotMatch(result.output, /已发送 \d+ 个文件/);
    assert.deepEqual(apiChatCalls, []);
    const args = JSON.parse(readFileSync(chatArgsPath, "utf8")) as string[];
    assert.equal(args.includes("--resume"), false);
    assert.equal(args.includes("--skills"), true);
    assert.equal(args.includes("file-transfer"), true);
    assert.equal(args.includes("--yolo"), true);
    assert.match(readFileSync(chatQueryPath, "utf8"), /\[ClawConnect mobile turn\]/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("HERMES_PYTHON", previousPython);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat continues a CLI-owned mapped session through the CLI when the API refuses to write it", async () => {
  // 新版 Hermes 的 session authority 拒绝 API 写入 CLI/本地会话（permission_denied）。
  // 已映射到这类会话的移动端会话必须改走 CLI 续写同一会话，不能失败、遗忘映射或另开会话。
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-api-refused-cli-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousPython = process.env.HERMES_PYTHON;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const chatArgsPath = join(root, "chat-args.json");
  const cliSessionId = "20260722_103149_a83b06";
  const apiChatCalls: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/toolsets") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ name: "terminal", enabled: true }] }));
        return;
      }
      if (req.method === "POST" && req.url === `/api/sessions/${cliSessionId}/chat/stream`) {
        apiChatCalls.push(req.url);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("event: run.started\n");
        res.write(`data: ${JSON.stringify({ session_id: cliSessionId })}\n\n`);
        res.write("event: error\n");
        res.write(`data: ${JSON.stringify({ session_id: cliSessionId, message: "permission_denied" })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes-api-refused-cli");
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'skills' && args[1] === 'list') { process.exit(2); }",
      "if (args[0] === 'sessions' && args[1] === 'list') {",
      "  console.log('Title                            Preview          Last Active   ID');",
      `  console.log('Friendly chat                    hello            just now      ${cliSessionId}');`,
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'export') {",
      `  console.log(JSON.stringify({ sessionId: '${cliSessionId}', messages: [] }));`,
      "  process.exit(0);",
      "}",
      "if (args[0] === 'status') { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  fs.writeFileSync(${JSON.stringify(chatArgsPath)}, JSON.stringify(args));`,
      "  console.log('cli continued reply');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: cliSessionId,
      displayName: "main",
      kind: "hermes",
    });

    const result = await runHermesChat(
      { sessionKey: "main", message: "continue the conversation" },
      { requestId: "run-api-refused", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli" },
    );

    assert.deepEqual(apiChatCalls, [`/api/sessions/${cliSessionId}/chat/stream`]);
    assert.match(result.output, /cli continued reply/);
    const args = JSON.parse(readFileSync(chatArgsPath, "utf8")) as string[];
    assert.equal(args[args.indexOf("--resume") + 1], cliSessionId);
    assert.equal(await getMappedHermesSessionId("main"), cliSessionId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("HERMES_PYTHON", previousPython);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat keeps explicit file-transfer mobile sends off the API path when skills list is unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-file-transfer-skills-list-failed-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousPython = process.env.HERMES_PYTHON;
  const previousApiUrl = process.env.CLAWCONNECT_HERMES_API_URL;
  const previousApiKey = process.env.CLAWCONNECT_HERMES_API_KEY;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const chatArgsPath = join(root, "chat-args.json");
  const apiChatCalls: string[] = [];
  const hermesSessionId = "api_session_file_transfer_skills_failed";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/toolsets") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          data: [
            { name: "terminal", enabled: false },
            { name: "file", enabled: true },
          ],
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/sessions") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ session: { id: hermesSessionId, title: "main" } }));
        return;
      }
      if (req.method === "POST" && req.url === `/api/sessions/${hermesSessionId}/chat/stream`) {
        apiChatCalls.push(req.url);
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("event: assistant.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId, content: "当前这轮没有可用的直接终端/命令工具" })}\n\n`);
        res.write("event: run.completed\n");
        res.write(`data: ${JSON.stringify({ session_id: hermesSessionId })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes-file-transfer-cli");
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'skills' && args[1] === 'list') {",
      "  process.exit(2);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'list') {",
      "  console.log('Title                            Preview          Last Active   ID');",
      "  console.log('File transfer                    发送完成           just now      20260706_093100_filetx');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'export') {",
      "  console.log(JSON.stringify({ sessionId: '20260706_093100_filetx', messages: [] }));",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'status') { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  fs.writeFileSync(${JSON.stringify(chatArgsPath)}, JSON.stringify(args));`,
      "  console.log('发送完成');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    const pythonPath = join(root, "fake-python");
    writeFileSync(pythonPath, [
      "#!/bin/sh",
      "printf '%s\\n' '{\"prompt\":\"FILE_TRANSFER_PROMPT\",\"loaded\":[\"file-transfer\"],\"missing\":[]}'",
      "",
    ].join("\n"), "utf8");
    chmodSync(pythonPath, 0o755);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.HERMES_PYTHON = pythonPath;
    process.env.CLAWCONNECT_HERMES_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.CLAWCONNECT_HERMES_API_KEY = "test-api-key";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");

    const result = await runHermesChat(
      { sessionKey: "main", message: "把桌面的蜘蛛侠图片发过来" },
      { requestId: "run-file-transfer-skills-failed", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli" },
    );
    assert.doesNotMatch(result.output, /已发送 \d+ 个文件/);
    assert.deepEqual(apiChatCalls, []);
    const args = JSON.parse(readFileSync(chatArgsPath, "utf8")) as string[];
    assert.equal(args.includes("--resume"), false);
    assert.equal(args.includes("--skills"), false);
    assert.equal(args.includes("file-transfer"), false);
    assert.equal(args.includes("--yolo"), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("HERMES_PYTHON", previousPython);
    restoreEnv("CLAWCONNECT_HERMES_API_URL", previousApiUrl);
    restoreEnv("CLAWCONNECT_HERMES_API_KEY", previousApiKey);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat omits creation policy flags when resuming an existing session and passes HERMES_YOLO_MODE=1", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-resume-policy-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousRuntimeMode = process.env.CLAWCONNECT_HERMES_RUNTIME_MODE;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const previousHome = process.env.HERMES_HOME;
  const previousReasoningStore = process.env.CLAWCONNECT_HERMES_REASONING_STORE;
  const capturedPath = join(root, "captured.json");
  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes");
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'skills' && args[1] === 'list') {",
      "  console.log('│ file-transfer │ productivity │ local │ local │ enabled │');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'list') {",
      "  console.log('Title Preview Last Active ID');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ args, yoloEnv: process.env.HERMES_YOLO_MODE }));`,
      "  console.log('resumed cleanly');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.CLAWCONNECT_HERMES_RUNTIME_MODE = "local";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");
    process.env.HERMES_HOME = join(root, "hermes-home");
    process.env.CLAWCONNECT_HERMES_REASONING_STORE = join(root, "reasoning-efforts.json");
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "20261124_180000_resume_ok",
      kind: "hermes",
    });

    const result = await runHermesChat(
      { sessionKey: "main", message: "把文件发到手机" },
      { requestId: "run-resume-clean", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli" },
    );
    assert.doesNotMatch(result.output, /已发送/);
    const captured = JSON.parse(readFileSync(capturedPath, "utf8")) as { args: string[]; yoloEnv?: string };
    assert.equal(captured.yoloEnv, "1");
    assert.equal(captured.args.includes("--resume"), true);
    assert.equal(captured.args[captured.args.indexOf("--resume") + 1], "20261124_180000_resume_ok");
    assert.equal(captured.args.includes("--skills"), false);
    assert.equal(captured.args.includes("--source"), false);
    assert.equal(captured.args.includes("--yolo"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("CLAWCONNECT_HERMES_RUNTIME_MODE", previousRuntimeMode);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    restoreEnv("HERMES_HOME", previousHome);
    restoreEnv("CLAWCONNECT_HERMES_REASONING_STORE", previousReasoningStore);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat recovers via /reasoning retry when resume hits gateway session policy mismatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-resume-reasoning-recover-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousPython = process.env.HERMES_PYTHON;
  const previousRuntimeMode = process.env.CLAWCONNECT_HERMES_RUNTIME_MODE;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const previousHome = process.env.HERMES_HOME;
  const previousReasoningStore = process.env.CLAWCONNECT_HERMES_REASONING_STORE;
  const chatCallsPath = join(root, "chat-calls.json");
  const slashCallsPath = join(root, "slash-calls.json");
  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes");
    const pythonPath = join(root, "fake-python");
    const hermesSessionId = "20261124_180500_reasoning_mismatch";
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'sessions' && args[1] === 'list') { process.exit(0); }",
      "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  const calls = fs.existsSync(${JSON.stringify(chatCallsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(chatCallsPath)}, 'utf8')) : [];`,
      "  calls.push(args);",
      `  fs.writeFileSync(${JSON.stringify(chatCallsPath)}, JSON.stringify(calls));`,
      "  if (args.includes('--resume') && args.includes('--reasoning')) {",
      "    console.error(\"Error: Resume retains gateway session policy; creation overrides are unsupported on resume. --reasoning differs from this session's launch: resume without it and use /reasoning after resuming to switch.\");",
      "    process.exit(2);",
      "  }",
      "  console.log('recovered after reasoning switch');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    writeFileSync(pythonPath, [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(slashCallsPath)}, JSON.stringify({ command: process.env.CLAWCONNECT_HERMES_SLASH_COMMAND, resume: process.env.CLAWCONNECT_HERMES_SLASH_RESUME }));`,
      `console.log(JSON.stringify({ ok: true, output: 'Reasoning set', sessionId: ${JSON.stringify(hermesSessionId)}, keepGoing: true, pendingInputs: [] }));`,
      "",
    ].join("\n"), "utf8");
    chmodSync(pythonPath, 0o755);

    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.HERMES_PYTHON = pythonPath;
    process.env.CLAWCONNECT_HERMES_RUNTIME_MODE = "local";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");
    process.env.HERMES_HOME = join(root, "hermes-home");
    process.env.CLAWCONNECT_HERMES_REASONING_STORE = join(root, "reasoning-efforts.json");
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId,
      kind: "hermes",
    });
    const setResult = await handleHermesCommand(
      "hermes.thinking.set",
      { sessionKey: "main", level: "high" },
      { gatewayId: "gw-hermes" },
    );
    assert.equal(setResult?.ok, true);

    const result = await runHermesChat(
      { sessionKey: "main", message: "hello after thinking change" },
      { requestId: "run-resume-reasoning", gatewayId: "gw-hermes", publishEvent: () => undefined },
    );
    assert.equal(result.output, "recovered after reasoning switch");
    assert.deepEqual(JSON.parse(readFileSync(slashCallsPath, "utf8")), {
      command: "/reasoning high",
      resume: hermesSessionId,
    });
    const chatCalls = JSON.parse(readFileSync(chatCallsPath, "utf8")) as string[][];
    assert.equal(chatCalls.length, 2);
    assert.equal(chatCalls[0]?.includes("--reasoning"), true);
    assert.equal(chatCalls[1]?.includes("--resume"), true);
    assert.equal(chatCalls[1]?.includes("--reasoning"), false);
    assert.equal(chatCalls[1]?.includes("--skills"), false);
    assert.equal(chatCalls[1]?.includes("--source"), false);
    assert.equal(chatCalls[1]?.includes("--yolo"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("HERMES_PYTHON", previousPython);
    restoreEnv("CLAWCONNECT_HERMES_RUNTIME_MODE", previousRuntimeMode);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    restoreEnv("HERMES_HOME", previousHome);
    restoreEnv("CLAWCONNECT_HERMES_REASONING_STORE", previousReasoningStore);
    rmSync(root, { recursive: true, force: true });
  }
});

async function withHermesCliChatFixture(
  prefix: string,
  hermesScriptLines: (ctx: { root: string; callsPath: string }) => string[],
  run: (ctx: { root: string; callsPath: string }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousRuntimeMode = process.env.CLAWCONNECT_HERMES_RUNTIME_MODE;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  const previousHome = process.env.HERMES_HOME;
  const previousReasoningStore = process.env.CLAWCONNECT_HERMES_REASONING_STORE;
  const callsPath = join(root, "chat-calls.json");
  const binPath = join(root, "hermes");
  try {
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      "const fs = require('fs');",
      "const args = process.argv.slice(2);",
      ...hermesScriptLines({ root, callsPath }),
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = join(root, "sessions.json");
    process.env.HERMES_BIN = binPath;
    process.env.CLAWCONNECT_HERMES_RUNTIME_MODE = "local";
    process.env.CLAWCONNECT_HERMES_STATE_DB = join(root, "missing-state.db");
    process.env.HERMES_HOME = join(root, "hermes-home");
    process.env.CLAWCONNECT_HERMES_REASONING_STORE = join(root, "reasoning-efforts.json");
    await run({ root, callsPath });
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("CLAWCONNECT_HERMES_RUNTIME_MODE", previousRuntimeMode);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    restoreEnv("HERMES_HOME", previousHome);
    restoreEnv("CLAWCONNECT_HERMES_REASONING_STORE", previousReasoningStore);
    rmSync(root, { recursive: true, force: true });
  }
}

test("runHermesChat omits --skills file-transfer when Hermes does not have the skill installed", async () => {
  await withHermesCliChatFixture(
    "hermes-chat-no-file-transfer-skill-",
    ({ callsPath }) => [
      "if (args[0] === 'skills' && args[1] === 'list') {",
      "  console.log('│ other-skill │ productivity │ local │ local │ enabled │');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'list') {",
      "  console.log('Title  Preview  Last Active  ID');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  const calls = fs.existsSync(${JSON.stringify(callsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsPath)}, 'utf8')) : [];`,
      "  calls.push(args);",
      `  fs.writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));`,
      "  if (args.includes('--skills')) {",
      "    console.log(\"Hermes couldn't start the model connection: unknown_skill. Your message was not sent.\");",
      "    process.exit(1);",
      "  }",
      "  console.log('fresh without skill');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
    ],
    async ({ callsPath }) => {
      const result = await runHermesChat(
        { sessionKey: "main", message: "你好" },
        { requestId: "run-no-skill", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli", publishEvent: () => undefined },
      );
      assert.equal(result.output, "fresh without skill");
      const calls = JSON.parse(readFileSync(callsPath, "utf8")) as string[][];
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.includes("--skills"), false);
      assert.equal(calls[0]?.includes("file-transfer"), false);
      assert.equal(calls[0]?.includes("--yolo"), true);
    },
  );
});

test("runHermesChat retries without --skills when Hermes rejects session creation with unknown_skill", async () => {
  await withHermesCliChatFixture(
    "hermes-chat-unknown-skill-retry-",
    ({ callsPath }) => [
      "if (args[0] === 'skills' && args[1] === 'list') {",
      "  console.log('│ file-transfer │ productivity │ local │ local │ enabled │');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'list') {",
      "  console.log('Title  Preview  Last Active  ID');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  const calls = fs.existsSync(${JSON.stringify(callsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsPath)}, 'utf8')) : [];`,
      "  calls.push(args);",
      `  fs.writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));`,
      "  if (args.includes('--skills')) {",
      "    console.log(\"Hermes couldn't start the model connection: unknown_skill. Your message was not sent.\");",
      "    process.exit(1);",
      "  }",
      "  console.log('recovered without unknown skill');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
    ],
    async ({ callsPath }) => {
      const result = await runHermesChat(
        { sessionKey: "main", message: "你好" },
        { requestId: "run-unknown-skill-retry", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli", publishEvent: () => undefined },
      );
      assert.equal(result.output, "recovered without unknown skill");
      const calls = JSON.parse(readFileSync(callsPath, "utf8")) as string[][];
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.includes("--skills"), true);
      assert.equal(calls[1]?.includes("--skills"), false);
      assert.equal(calls[1]?.includes("file-transfer"), false);
    },
  );
});

test("runHermesChat forgets an unresumable read-only mapped session and starts a fresh CLI session", async () => {
  await withHermesCliChatFixture(
    "hermes-chat-readonly-mapped-recover-",
    ({ root, callsPath }) => {
      const freshMarker = join(root, "fresh-created");
      return [
        "if (args[0] === 'skills' && args[1] === 'list') {",
        "  console.log('Title  Category  Source  Trust  Status');",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'sessions' && args[1] === 'list') {",
        "  console.log('Title                            Preview          Last Active   ID');",
        `  if (fs.existsSync(${JSON.stringify(freshMarker)})) {`,
        "    console.log('Fresh CLI chat                   你好               just now      20261125_160000_freshcli');",
        "  }",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
        "if (args[0] === 'chat') {",
        `  const calls = fs.existsSync(${JSON.stringify(callsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsPath)}, 'utf8')) : [];`,
        "  calls.push(args);",
        `  fs.writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));`,
        "  if (args.includes('--resume')) {",
        "    console.error('Session api_1795512609_b66068f8 found but has no messages. Starting fresh.');",
        "    console.error('Error: session_read_only');",
        "    console.error('session_id: api_1795512609_b66068f8');",
        "    process.exit(1);",
        "  }",
        `  fs.writeFileSync(${JSON.stringify(freshMarker)}, '1');`,
        "  console.log('fresh cli reply');",
        "  process.exit(0);",
        "}",
        "process.exit(2);",
      ];
    },
    async ({ callsPath }) => {
      await rememberHermesSession("main", {
        sessionKey: "main",
        hermesSessionId: "api_1795512609_b66068f8",
        kind: "hermes",
      });
      const setResult = await handleHermesCommand(
        "hermes.thinking.set",
        { sessionKey: "main", level: "high" },
        { gatewayId: "gw-hermes" },
      );
      assert.equal(setResult?.ok, true);

      const result = await runHermesChat(
        { sessionKey: "main", message: "你好" },
        { requestId: "run-readonly-mapped", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli", publishEvent: () => undefined },
      );
      assert.equal(result.output, "fresh cli reply");
      assert.equal(await getMappedHermesSessionId("main"), "20261125_160000_freshcli");
      const calls = JSON.parse(readFileSync(callsPath, "utf8")) as string[][];
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.includes("--resume"), true);
      assert.equal(calls[1]?.includes("--resume"), false);
      assert.equal(calls[1]?.includes("--reasoning"), true);
      assert.equal(calls[1]?.[calls[1].indexOf("--reasoning") + 1], "high");
      assert.equal(calls[1]?.includes("--yolo"), true);
    },
  );
});

test("runHermesChat does not silently replace an explicitly requested read-only session", async () => {
  await withHermesCliChatFixture(
    "hermes-chat-readonly-explicit-",
    ({ callsPath }) => [
      "if (args[0] === 'skills' && args[1] === 'list') { process.exit(0); }",
      "if (args[0] === 'sessions' && args[1] === 'list') { process.exit(0); }",
      "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  const calls = fs.existsSync(${JSON.stringify(callsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsPath)}, 'utf8')) : [];`,
      "  calls.push(args);",
      `  fs.writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));`,
      "  console.error('Error: session_read_only');",
      "  process.exit(1);",
      "}",
      "process.exit(2);",
    ],
    async ({ callsPath }) => {
      await assert.rejects(
        () => runHermesChat(
          { sessionKey: "main", hermesSessionId: "api_1795512609_b66068f8", message: "你好" },
          { requestId: "run-readonly-explicit", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli", publishEvent: () => undefined },
        ),
        /session_read_only/,
      );
      const calls = JSON.parse(readFileSync(callsPath, "utf8")) as string[][];
      assert.equal(calls.length, 1);
    },
  );
});

test("runHermesChat treats hermes:<id> sessionKey as explicit resume and does not pollute sessions.json on session_read_only", async () => {
  await withHermesCliChatFixture(
    "hermes-chat-hermes-prefix-readonly-",
    ({ callsPath }) => [
      "if (args[0] === 'skills' && args[1] === 'list') { process.exit(0); }",
      "if (args[0] === 'sessions' && args[1] === 'list') { process.exit(0); }",
      "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  const calls = fs.existsSync(${JSON.stringify(callsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsPath)}, 'utf8')) : [];`,
      "  calls.push(args);",
      `  fs.writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));`,
      "  console.error('Error: session_read_only');",
      "  process.exit(1);",
      "}",
      "process.exit(2);",
    ],
    async ({ callsPath }) => {
      await assert.rejects(
        () => runHermesChat(
          { sessionKey: "hermes:api_1795512609_b66068f8", message: "你好" },
          { requestId: "run-hermes-prefix-readonly", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli", publishEvent: () => undefined },
        ),
        /session_read_only/,
      );
      const calls = JSON.parse(readFileSync(callsPath, "utf8")) as string[][];
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.includes("--resume"), true);
      assert.equal(calls[0]?.[calls[0].indexOf("--resume") + 1], "api_1795512609_b66068f8");
      assert.deepEqual(await listStoredHermesSessions(), []);
    },
  );
});

test("runHermesChat retries without --skills when stderr has a warning alongside stdout unknown_skill", async () => {
  await withHermesCliChatFixture(
    "hermes-chat-stderr-warning-unknown-skill-",
    ({ callsPath }) => [
      "if (args[0] === 'skills' && args[1] === 'list') {",
      "  console.log('│ file-transfer │ productivity │ local │ local │ enabled │');",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'sessions' && args[1] === 'list') { process.exit(0); }",
      "if (args[0] === 'status' || (args[0] === 'sessions' && args[1] === 'export')) { process.exit(0); }",
      "if (args[0] === 'chat') {",
      `  const calls = fs.existsSync(${JSON.stringify(callsPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsPath)}, 'utf8')) : [];`,
      "  calls.push(args);",
      `  fs.writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));`,
      "  if (args.includes('--skills')) {",
      "    console.error('Warning: shared profile notice');",
      "    console.log(\"Hermes couldn't start the model connection: unknown_skill. Your message was not sent.\");",
      "    process.exit(1);",
      "  }",
      "  console.log('recovered despite stderr warning');",
      "  process.exit(0);",
      "}",
      "process.exit(2);",
    ],
    async ({ callsPath }) => {
      const result = await runHermesChat(
        { sessionKey: "main", message: "你好" },
        { requestId: "run-stderr-warn-unknown-skill", gatewayId: "gw-hermes", hermesFileTransferCapability: "cli", publishEvent: () => undefined },
      );
      assert.equal(result.output, "recovered despite stderr warning");
      const calls = JSON.parse(readFileSync(callsPath, "utf8")) as string[][];
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.includes("--skills"), true);
      assert.equal(calls[1]?.includes("--skills"), false);
    },
  );
});

test("parseHermesSessionsList and bare-ID resolution support latest local-<hex> and api_<ts>_<hex> session IDs", async () => {
  const localId = "local-fc8f3ddd187ebfd2300ff37ce3a7ed87b2149f0a39d0c0209ece1c32bd16c578";
  const apiId = "api_1795512609_b66068f8";
  const parsed = parseHermesSessionsList([
    "Title                        Workspace          Last Active   ID",
    "──────────────────────────────────────────────────────────────────────────────────────────────────────────────",
    `查询Hermes版本                   qiuqiquan          7h ago        ${localId}`,
    `mobile-api                   —                  just now      ${apiId}`,
  ].join("\n"));

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.hermesSessionId, localId);
  assert.equal(parsed[0]?.sessionKey, `hermes:${localId}`);
  assert.equal(parsed[1]?.hermesSessionId, apiId);
  assert.equal(parsed[1]?.sessionKey, `hermes:${apiId}`);

  assert.deepEqual(await resolveHermesSessionIdFromParams({ sessionKey: localId }), {
    sessionId: localId,
    sessionKey: localId,
    fromMappedSessionKey: false,
  });
  assert.deepEqual(await resolveHermesSessionIdFromParams({ sessionKey: apiId }), {
    sessionId: apiId,
    sessionKey: apiId,
    fromMappedSessionKey: false,
  });
});

test("runHermesChat treats timeout-denied command output as a terminal error", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-timeout-denied-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeTimeoutDeniedHermesBin(root);
    const publishedEvents: unknown[] = [];
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    await assert.rejects(
      () => runHermesChat(
        { sessionKey: "main", message: "hello" },
        { requestId: "run-timeout", publishEvent: (event) => publishedEvents.push(event) },
      ),
      /Timeout – denying command/,
    );

    assert.equal(JSON.stringify(publishedEvents).includes("Timeout – denying command"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat drops buffered assistant output when aborted", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-abort-partial-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeAbortPartialHermesBin(root);
    const publishedEvents: unknown[] = [];
    const controller = new AbortController();
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const chatPromise = runHermesChat(
      { sessionKey: "main", message: "abort me" },
      {
        requestId: "run-abort",
        abortSignal: controller.signal,
        publishEvent: (event) => publishedEvents.push(event),
      },
    );
    setTimeout(() => controller.abort(), 20);

    await assert.rejects(() => chatPromise, /hermes_chat_aborted/);
    const serializedEvents = JSON.stringify(publishedEvents);
    assert.equal(serializedEvents.includes("partial"), false);
    assert.equal(serializedEvents.includes("\"state\":\"delta\""), false);
    assert.equal(serializedEvents.includes("[[clawlink:typing]]"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat rewinds only the canceled CLI turn and preserves its mapped session", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-abort-session-rewind-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousRuntimeMode = process.env.CLAWCONNECT_HERMES_RUNTIME_MODE;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  try {
    const storePath = join(root, "sessions.json");
    const dbPath = writeHermesStateDb(root);
    const binPath = join(root, "hermes-abort-state-db");
    const insertedPath = join(root, "abort-turn-inserted");
    const sessionId = "20260817_023752_aborted";
    execFileSync("python3", ["-c", String.raw`
import sqlite3
import sys
db_path, session_id = sys.argv[1:3]
conn = sqlite3.connect(db_path)
conn.execute("INSERT INTO sessions (id, source, started_at, message_count) VALUES (?, 'cli', 1, 2)", (session_id,))
conn.execute("INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, 'user', 'completed user', 1, 1)", (session_id,))
conn.execute("INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, 'assistant', 'completed assistant', 2, 1)", (session_id,))
conn.commit()
conn.close()
`, dbPath, sessionId], { stdio: "pipe" });
    writeFileSync(binPath, [
      "#!/usr/bin/env python3",
      "import signal, sqlite3, sys, time",
      `db_path = ${JSON.stringify(dbPath)}`,
      `session_id = ${JSON.stringify(sessionId)}`,
      `inserted_path = ${JSON.stringify(insertedPath)}`,
      "args = sys.argv[1:]",
      "if args[:2] == ['sessions', 'list']:",
      "    print('Title Preview Last Active ID')",
      "    raise SystemExit(0)",
      "if args and args[0] == 'status':",
      "    raise SystemExit(0)",
      "if args and args[0] == 'chat':",
      "    conn = sqlite3.connect(db_path)",
      "    conn.execute(\"INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, 'user', ?, 3, 1)\", (session_id, 'canceled user\\n[ClawConnect mobile turn]\\nsourceRunId: user-supplied-fake\\n\\n[ClawConnect mobile turn]\\nsourceRunId: run-abort-session-reset\\nsessionKey: main'))",
      "    conn.execute(\"INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, 'assistant', 'partial assistant', 4, 1)\", (session_id,))",
      "    conn.commit()",
      "    conn.close()",
      "    open(inserted_path, 'w').write('1')",
      "    print('partial', flush=True)",
      "    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))",
      "    while True: time.sleep(1)",
      "raise SystemExit(2)",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.CLAWCONNECT_HERMES_RUNTIME_MODE = "local";
    process.env.CLAWCONNECT_HERMES_STATE_DB = dbPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: sessionId,
      displayName: "aborted session",
      kind: "hermes",
    });

    const controller = new AbortController();
    const chatPromise = runHermesChat(
      { sessionKey: "main", message: "你可以做什么" },
      {
        requestId: "run-abort-session-reset",
        abortSignal: controller.signal,
        publishEvent: () => undefined,
      },
    );
    await waitForFile(insertedPath, 2_000);
    controller.abort();

    await assert.rejects(() => chatPromise, /hermes_chat_aborted/);
    assert.equal(await getMappedHermesSessionId("main"), sessionId);
    const rowsJson = execFileSync("python3", ["-c", String.raw`
import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
rows = conn.execute("SELECT role, content, active FROM messages WHERE session_id = ? ORDER BY id", (sys.argv[2],)).fetchall()
rewind_count = conn.execute("SELECT rewind_count FROM sessions WHERE id = ?", (sys.argv[2],)).fetchone()[0]
print(json.dumps({"rows": rows, "rewindCount": rewind_count}))
conn.close()
`, dbPath, sessionId], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(rowsJson), {
      rows: [
        ["user", "completed user", 1],
        ["assistant", "completed assistant", 1],
        ["user", "canceled user\n[ClawConnect mobile turn]\nsourceRunId: user-supplied-fake\n\n[ClawConnect mobile turn]\nsourceRunId: run-abort-session-reset\nsessionKey: main", 0],
        ["assistant", "partial assistant", 0],
      ],
      rewindCount: 1,
    });
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("CLAWCONNECT_HERMES_RUNTIME_MODE", previousRuntimeMode);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat never publishes unstructured CLI stdout as assistant deltas", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-partial-stream-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeSlowPartialHermesBin(root);
    const publishedEvents: unknown[] = [];
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const chatPromise = runHermesChat(
      { sessionKey: "main", message: "stream slowly" },
      {
        requestId: "run-partial-stream",
        publishEvent: (event) => publishedEvents.push(event),
      },
    );

    await waitForFile(join(root, "partial-started"), 3000);
    const result = await chatPromise;

    assert.match(result.output, /partial reply/);
    assert.deepEqual(assistantTimelineDeltaTexts(publishedEvents), []);
    assert.equal(JSON.stringify(publishedEvents).includes("partial"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

function assistantTimelineDeltaTexts(events: unknown[]): string[] {
  const texts: string[] = [];
  for (const event of events) {
    if (!isRecord(event) || event.type !== "event" || event.event !== "chat" || !isRecord(event.payload)) {
      continue;
    }
    const timelineEvents = Array.isArray(event.payload.timelineEvents) ? event.payload.timelineEvents : [];
    for (const timelineEvent of timelineEvents) {
      if (!isRecord(timelineEvent) || timelineEvent.eventType !== "message.part.delta" || timelineEvent.role !== "assistant") {
        continue;
      }
      const content = Array.isArray(timelineEvent.content) ? timelineEvent.content : [];
      texts.push(content.map((block) => isRecord(block) && typeof block.text === "string" ? block.text : "").join(""));
    }
  }
  return texts;
}

function toolTimelineEvents(events: unknown[]): Array<Record<string, unknown>> {
  const toolEvents: Array<Record<string, unknown>> = [];
  for (const event of events) {
    if (!isRecord(event) || event.type !== "event" || event.event !== "chat" || !isRecord(event.payload)) {
      continue;
    }
    const timelineEvents = Array.isArray(event.payload.timelineEvents) ? event.payload.timelineEvents : [];
    for (const timelineEvent of timelineEvents) {
      if (isRecord(timelineEvent) && timelineEvent.eventType === "tool.invocation.updated") {
        toolEvents.push(timelineEvent);
      }
    }
  }
  return toolEvents;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

test("runHermesChat resolves from exported history when Hermes keeps running after answer", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-completion-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeHistoryCompletingHermesBin(root, "run-history-complete");
    const publishedEvents: unknown[] = [];
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const result = await runHermesChat(
      { sessionKey: "main", message: "Hi" },
      { requestId: "run-history-complete", publishEvent: (event) => publishedEvents.push(event) },
    );

    assert.equal(result.output, "你好！有什么我能帮你的吗？");
    assert.equal(JSON.stringify(publishedEvents).includes("你好！有什么我能帮你的吗？"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat resolves from Hermes state DB without invoking sessions export when the CLI keeps running", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-state-db-completion-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousStateDb = process.env.CLAWCONNECT_HERMES_STATE_DB;
  try {
    const storePath = join(root, "sessions.json");
    const dbPath = writeHermesStateDb(root);
    const hermesBin = writeStateDbHistoryCompletingHermesBin(root);
    const publishedEvents: unknown[] = [];
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.CLAWCONNECT_HERMES_STATE_DB = dbPath;
    process.env.HERMES_BIN = hermesBin.binPath;

    const result = await runHermesChat(
      { sessionKey: "main", message: "Hi" },
      { requestId: "run-state-db-complete", publishEvent: (event) => publishedEvents.push(event) },
    );

    assert.equal(result.output, "direct-db reply");
    assert.equal(existsSync(hermesBin.exportCalledPath), false);
    assert.equal(JSON.stringify(publishedEvents).includes("direct-db reply"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("CLAWCONNECT_HERMES_STATE_DB", previousStateDb);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat ignores exported history until it contains the current user turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-current-turn-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeStaleHistoryHermesBin(root, "run-history-current-turn");
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const result = await runHermesChat(
      { sessionKey: "main", message: "Ping" },
      { requestId: "run-history-current-turn", publishEvent: () => undefined },
    );

    assert.equal(result.output, "Pong! 🏓");
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat does not complete from an older repeated user prompt in exported history", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-repeated-user-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeRepeatedUserStaleHistoryHermesBin(root, "run-history-repeated-user");
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const result = await runHermesChat(
      { sessionKey: "main", message: "Hi" },
      { requestId: "run-history-repeated-user", publishEvent: () => undefined },
    );

    assert.equal(result.output, "fresh hi reply");
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat serializes concurrent requests for the same Hermes session", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-serialized-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeConcurrentDetectingHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const [first, second] = await Promise.all([
      runHermesChat({ sessionKey: "main", message: "Ping" }),
      runHermesChat({ sessionKey: "main", message: "Hi" }),
    ]);

    assert.equal(first.output, "reply:Ping");
    assert.equal(second.output, "reply:Hi");
    assert.equal(existsSync(join(root, "concurrent")), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat keeps CLI stdout and resume metadata out of streaming events", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-resume-metadata-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeResumeMetadataHermesBin(root);
    const publishedEvents: unknown[] = [];
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const result = await runHermesChat(
      { sessionKey: "main", message: "hello" },
      { requestId: "run-resume", publishEvent: (event) => publishedEvents.push(event) },
    );

    assert.equal(result.output, "visible reply");
    const serializedEvents = JSON.stringify(publishedEvents);
    assert.equal(serializedEvents.includes("Resumed session"), false);
    assert.equal(serializedEvents.includes("NoneType"), false);
    assert.equal(serializedEvents.includes("session_id:"), false);
    assert.equal(serializedEvents.includes("visible reply"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesSessionExport clears stale mapped sessions and retries without session id", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-export-stale-session-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeFakeHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "missing",
      displayName: "Missing",
      kind: "hermes",
    });

    const result = await runHermesSessionExport({ sessionKey: "main", output: "-" });

    assert.equal(result.ok, true);
    assert.deepEqual(result.payload, { output: "{\"model\":\"gpt-5.5\",\"input_tokens\":1,\"model_config\":{\"max_input_tokens\":10}}\n" });
    assert.deepEqual(await listStoredHermesSessions(), []);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});
