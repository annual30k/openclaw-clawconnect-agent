import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { runHermesSessionExport } from "./runtime/hermes-runtime-sessions.js";
import {
  hermesModelListResultFromPayload,
  modelItemsFromHermesModelOptionsPayload,
} from "./runtime/hermes-runtime-models.js";
import {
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
  waitForHermesDelta,
  writeHistoryCompletingHermesBin,
  writeStaleHistoryHermesBin,
  writeRepeatedUserStaleHistoryHermesBin,
  writeConcurrentDetectingHermesBin,
  writeBarrieredHistoryExportHermesBin,
  waitForFile,
  writeResumeMetadataHermesBin,
  writeHistoryHermesBin,
  writeUntimedHistoryHermesBin,
} from "./hermes-runtime-test-support.js";

test("runHermesChatHistory returns OpenClaw-shaped canonical history", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeHistoryHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "20260529_100000_history",
      displayName: "History",
      kind: "hermes",
    });

    const result = await runHermesChatHistory({ sessionKey: "main", limit: 10 });

    assert.equal(result.ok, true);
    assert.deepEqual(result.payload, {
      sessionKey: "main",
      sessionId: "20260529_100000_history",
      messages: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "hello" }],
          createdAt: "2026-05-29T02:00:00.000Z",
          seq: 1,
        },
        {
          id: "m2",
          role: "assistant",
          content: [
            { type: "text", text: "visible reply" },
            {
              type: "file",
              attachmentId: "file-history-1",
              fileId: "file-history-1",
              fileName: "report.pdf",
              mimeType: "application/pdf",
              transferState: "available",
            },
          ],
          createdAt: "2026-05-29T02:00:01.000Z",
          seq: 2,
        },
      ],
      items: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "hello" }],
          createdAt: "2026-05-29T02:00:00.000Z",
          seq: 1,
        },
        {
          id: "m2",
          role: "assistant",
          content: [
            { type: "text", text: "visible reply" },
            {
              type: "file",
              attachmentId: "file-history-1",
              fileId: "file-history-1",
              fileName: "report.pdf",
              mimeType: "application/pdf",
              transferState: "available",
            },
          ],
          createdAt: "2026-05-29T02:00:01.000Z",
          seq: 2,
        },
      ],
      hasMore: false,
      newestCursor: "seq:2",
      timelineSnapshot: {
        protocolVersion: 2,
        eventType: "history.snapshot.page",
        gatewayId: "clawconnect",
        sessionKey: "main",
        source: "history",
        cursor: null,
        hasMore: false,
        nextCursor: null,
        newestCursor: "seq:2",
        extensions: {
          orderPolicy: "transcript",
        },
        messages: [
          {
            turnId: "history-main-1-user",
            messageId: "m1",
            role: "user",
            messageState: "completed",
            createdAt: "2026-05-29T02:00:00.000Z",
            content: [{ type: "text", text: "hello" }],
            partId: "part-text-1",
            runId: "history-main-1-user",
            seq: 1,
            turnSeq: 1,
          },
          {
            turnId: "history-main-2-assistant",
            messageId: "m2",
            role: "assistant",
            messageState: "completed",
            createdAt: "2026-05-29T02:00:01.000Z",
            content: [
              { type: "text", text: "visible reply" },
              {
                type: "file",
                attachmentId: "file-history-1",
                fileId: "file-history-1",
                fileName: "report.pdf",
                mimeType: "application/pdf",
                transferState: "available",
              },
            ],
            attachmentIds: ["file-history-1"],
            partId: "part-text-1",
            runId: "history-main-2-assistant",
            seq: 2,
            turnSeq: 2,
          },
        ],
        attachments: [],
      },
    });
    assert.equal(JSON.stringify(result.payload).includes("Resumed session"), false);
    assert.equal(JSON.stringify(result.payload).includes("NoneType"), false);
    assert.equal(JSON.stringify(result.payload).includes("session_id:"), false);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChatHistory projection v3 rejects missing gateway, source ids, or source seq", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-v3-identity-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes");
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "hermes-v3-identity",
      displayName: "v3 identity",
      kind: "hermes",
    });
    const validExport = {
      sessionId: "hermes-v3-identity",
      messages: [{ id: "source-1", seq: 1, role: "user", content: "hello" }],
    };
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      `console.log(${JSON.stringify(JSON.stringify(validExport))});`,
      "",
    ].join("\n"));
    chmodSync(binPath, 0o755);

    await assert.rejects(
      runHermesChatHistory({ sessionKey: "main", projectionVersion: 3, limit: 10 }),
      /gatewayId/,
    );

    const invalidExport = {
      sessionId: "hermes-v3-identity",
      messages: [{ seq: 1, role: "user", content: "hello" }],
    };
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      `console.log(${JSON.stringify(JSON.stringify(invalidExport))});`,
      "",
    ].join("\n"));
    const invalidResult = runHermesChatHistory({
      sessionKey: "main",
      projectionVersion: 3,
      projectionGatewayId: "gw-hermes",
      limit: 10,
    });
    await assert.rejects(invalidResult, /sourceMessageId/);

    const invalidSeqExport = {
      sessionId: "hermes-v3-identity",
      messages: [{ id: "source-1", role: "user", content: "hello" }],
    };
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      `console.log(${JSON.stringify(JSON.stringify(invalidSeqExport))});`,
      "",
    ].join("\n"));
    await assert.rejects(
      runHermesChatHistory({
        sessionKey: "main",
        projectionVersion: 3,
        projectionGatewayId: "gw-hermes",
        limit: 10,
      }),
      /sourceOrderSeq/,
    );
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChatHistory projection v3 accepts real Hermes export numeric ids without seq and skips session_meta/inactive rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-v3-export-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = join(root, "hermes");
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    const realStyleExport = {
      session_id: "hermes-v3-real-export",
      messages: [
        { id: 9, role: "session_meta", content: "{\"surface\":\"cli\"}", active: 1 },
        { id: 10, role: "user", content: "hello export", timestamp: 1_780_000_000 },
        { id: 11, role: "assistant", content: "rewound draft", active: 0, timestamp: 1_780_000_001 },
        { id: 12, role: "assistant", content: "final export reply", timestamp: 1_780_000_002 },
      ],
    };
    writeFileSync(binPath, [
      "#!/usr/bin/env node",
      `console.log(${JSON.stringify(JSON.stringify(realStyleExport))});`,
      "",
    ].join("\n"));
    chmodSync(binPath, 0o755);

    const result = await runHermesChatHistory({
      sessionKey: "hermes:hermes-v3-real-export",
      sessionId: "hermes-v3-real-export",
      projectionVersion: 3,
      projectionGatewayId: "gw-hermes",
      limit: 10,
    });

    assert.equal(result.ok, true);
    const payload = result.payload as {
      messages: Array<{ id: string; role: string; seq: number; content: Array<{ text?: string }> }>;
    };
    assert.deepEqual(payload.messages.map((message) => [message.id, message.role, message.seq, message.content[0]?.text]), [
      ["10", "user", 10, "hello export"],
      ["12", "assistant", 12, "final export reply"],
    ]);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChatHistory does not emit epoch timestamps when export omits message times", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-untimed-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeUntimedHistoryHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "20260529_100000_history",
      displayName: "History",
      kind: "hermes",
    });

    const result = await runHermesChatHistory({ sessionKey: "main", limit: 10 });

    assert.equal(result.ok, true);
    const payload = result.payload as {
      messages: Array<{ createdAt: string }>;
      timelineSnapshot: { messages: Array<{ createdAt: string }> };
    };
    assert.deepEqual(payload.messages.map((message) => message.createdAt), [
      "2026-05-29T02:00:00.000Z",
      "2026-05-29T02:00:00.001Z",
    ]);
    assert.deepEqual(payload.timelineSnapshot.messages.map((message) => message.createdAt), [
      "2026-05-29T02:00:00.000Z",
      "2026-05-29T02:00:00.001Z",
    ]);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hermes command router handles chat.history canonically", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-router-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeHistoryHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    const result = await handleHermesCommand("chat.history", { sessionKey: "hermes:20260529_100000_history", limit: 1 });

    assert.equal(result?.ok, true);
    const payload = (result as { payload?: Record<string, unknown> }).payload ?? {};
    // Relay 只消费 canonical timelineSnapshot；legacy messages/items 不再随 res 重复传输。
    assert.equal("messages" in payload, false);
    assert.equal("items" in payload, false);
    const snapshot = payload.timelineSnapshot as { messages?: Array<Record<string, unknown>> } | undefined;
    assert.deepEqual(snapshot?.messages?.map((message) => [message.role, message.seq]), [["assistant", 2]]);
    assert.deepEqual(
      (snapshot?.messages?.[0]?.content as Array<Record<string, unknown>>).map((block) => block.type),
      ["text", "file"],
    );
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChatHistory reuses normalized history for the same session export hash", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-cache-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writePagedHistoryHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "20260529_100000_history",
      displayName: "History",
      kind: "hermes",
    });

    const newest = await runHermesChatHistory({ sessionKey: "main", limit: 2 });
    const older = await runHermesChatHistory({
      sessionKey: "main",
      limit: 2,
      cursor: (newest.payload as { nextCursor?: string }).nextCursor,
      direction: "older",
    });

    assert.equal(newest.ok, true);
    assert.equal(older.ok, true);
    assert.deepEqual((newest.payload as { messages?: Array<{ seq: number }> }).messages?.map((message) => message.seq), [3, 4]);
    assert.deepEqual((older.payload as { messages?: Array<{ seq: number }> }).messages?.map((message) => message.seq), [1, 2]);
    const newestThirdMessage = (newest.payload as { messages?: unknown[] }).messages?.[0];
    const newerFromOlderPage = await runHermesChatHistory({
      sessionKey: "main",
      limit: 1,
      cursor: (older.payload as { newestCursor?: string }).newestCursor,
      direction: "newer",
    });
    assert.equal(newerFromOlderPage.ok, true);
    assert.equal((newerFromOlderPage.payload as { messages?: unknown[] }).messages?.[0], newestThirdMessage);

    const explicitSessionIdPage = await runHermesChatHistory({
      sessionKey: "main",
      sessionId: "20260529_100000_history",
      limit: 1,
      cursor: "seq:2",
      direction: "newer",
    });
    assert.equal(explicitSessionIdPage.ok, true);
    assert.equal((explicitSessionIdPage.payload as { messages?: unknown[] }).messages?.[0], newestThirdMessage);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChatHistory invalidates normalized history when the export hash changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-cache-invalidate-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const payloadPath = join(root, "history-payload.json");
    const binPath = writeMutableHistoryHermesBin(root, payloadPath);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    await rememberHermesSession("main", {
      sessionKey: "main",
      hermesSessionId: "20260529_100000_history",
      displayName: "History",
      kind: "hermes",
    });
    writeFileSync(payloadPath, JSON.stringify({
      sessionId: "20260529_100000_history",
      messages: [{ id: "m1", role: "assistant", content: "first", createdAt: "2026-05-29T02:00:01.000Z" }],
    }));

    const first = await runHermesChatHistory({ sessionKey: "main", limit: 1 });
    writeFileSync(payloadPath, JSON.stringify({
      sessionId: "20260529_100000_history",
      messages: [{ id: "m1", role: "assistant", content: "second", createdAt: "2026-05-29T02:00:01.000Z" }],
    }));
    const second = await runHermesChatHistory({ sessionKey: "main", limit: 1 });

    const firstMessage = (first.payload as { messages?: Array<{ content: unknown }> }).messages?.[0];
    const secondMessage = (second.payload as { messages?: Array<{ content: unknown }> }).messages?.[0];
    assert.deepEqual(firstMessage?.content, [{ type: "text", text: "first" }]);
    assert.deepEqual(secondMessage?.content, [{ type: "text", text: "second" }]);
    assert.notEqual(secondMessage, firstMessage);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat is not blocked by a concurrent Hermes history export", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-history-export-concurrent-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  let allowExportCompletePath: string | undefined;
  try {
    const storePath = join(root, "sessions.json");
    const hermesSessionId = "20260707_120000_concurrent";
    const hermesBin = writeBarrieredHistoryExportHermesBin(root, hermesSessionId);
    allowExportCompletePath = hermesBin.allowExportCompletePath;
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = hermesBin.binPath;
    const historyPromise = runHermesChatHistory({ sessionKey: "main", sessionId: hermesSessionId, limit: 10 });
    await waitForFile(hermesBin.exportActivePath, 5000);
    const chatPromise = runHermesChat({ sessionKey: "main", message: "Ping" });
    await waitForFile(hermesBin.concurrentPath, 5000);
    writeFileSync(hermesBin.allowExportCompletePath, "1");

    const [history, chat] = await Promise.all([historyPromise, chatPromise]);
    assert.equal(history.ok, true);
    assert.equal(chat.output, "reply:Ping");
  } finally {
    if (allowExportCompletePath) {
      writeFileSync(allowExportCompletePath, "1");
    }
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat includes cached runtime context without message keyword matching", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-runtime-cache-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const binPath = writeFakeHermesBin(root);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;

    await readHermesStatusSnapshotAsync();
    const result = await runHermesChat({ sessionKey: "main", message: "你好" });

    assert.equal(result.output, "fresh reply");
    const args = readFileSync(`${binPath}.args`, "utf8");
    assert.match(args, /\[Hermes runtime context]/);
    assert.match(args, /model=gpt-5\.5, provider=OpenAI Codex/);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat does not reuse cached runtime context across Hermes environments", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-runtime-cache-scope-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  try {
    const storePath = join(root, "sessions.json");
    const firstBinPath = writeFakeHermesBin(root);
    const secondBinPath = join(root, "hermes-empty-status");
    const secondArgsPath = `${secondBinPath}.args`;
    writeFileSync(secondBinPath, [
      "#!/bin/sh",
      "if [ \"$1\" = \"sessions\" ] && [ \"$2\" = \"list\" ]; then",
      "  echo 'Title                            Preview          Last Active   ID'",
      "  echo 'Second reply                     second reply     just now      20260528_181501_abcd12'",
      "  exit 0",
      "fi",
      "if [ \"$1\" = \"sessions\" ] && [ \"$2\" = \"export\" ]; then",
      "  echo '{\"model\":\"second-model\",\"input_tokens\":1}'",
      "  exit 0",
      "fi",
      "if [ \"$1\" = \"status\" ]; then exit 0; fi",
      "if [ \"$1\" = \"chat\" ]; then",
      `  printf '%s\\n' "$@" > '${secondArgsPath.replace(/'/g, "'\\''")}'`,
      "  echo 'second reply'",
      "  exit 0",
      "fi",
      "echo \"unexpected args: $@\" >&2",
      "exit 2",
      "",
    ].join("\n"), "utf8");
    chmodSync(secondBinPath, 0o755);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = firstBinPath;
    await readHermesStatusSnapshotAsync();

    process.env.HERMES_BIN = secondBinPath;
    const result = await runHermesChat({ sessionKey: "main", message: "hello" });

    assert.equal(result.output, "second reply");
    const args = readFileSync(secondArgsPath, "utf8");
    assert.doesNotMatch(args, /\[Hermes runtime context]/);
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    rmSync(root, { recursive: true, force: true });
  }
});

test("runHermesChat closes unclosed CLI tool invocations when process exits cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "hermes-chat-tool-close-"));
  const previousStore = process.env.CLAWCONNECT_HERMES_SESSION_STORE;
  const previousBin = process.env.HERMES_BIN;
  const previousHermesHome = process.env.HERMES_HOME;
  try {
    const storePath = join(root, "sessions.json");
    const hermesHome = join(root, ".hermes");
    const hermesLogDir = join(hermesHome, "logs");
    mkdirSync(hermesLogDir, { recursive: true });
    const logPath = join(hermesLogDir, "agent.log");
    writeFileSync(logPath, "", "utf8");
    const binPath = join(root, "hermes-tool-exit");
    writeFileSync(binPath, [
      "#!/bin/sh",
      "if [ \"$1\" = \"chat\" ]; then",
      `  echo '2026-11-25 18:00:00,000 INFO [session] agent.tool_executor: tool terminal running' >> '${logPath.replace(/'/g, "'\\''")}'`,
      "  sleep 0.35",
      "  echo 'done'",
      "  exit 0",
      "fi",
      "if [ \"$1\" = \"sessions\" ] && [ \"$2\" = \"list\" ]; then echo 'ID'; exit 0; fi",
      "if [ \"$1\" = \"status\" ]; then exit 0; fi",
      "exit 0",
      "",
    ].join("\n"), "utf8");
    chmodSync(binPath, 0o755);
    process.env.CLAWCONNECT_HERMES_SESSION_STORE = storePath;
    process.env.HERMES_BIN = binPath;
    process.env.HERMES_HOME = hermesHome;

    const events: Array<{ event: string; payload: unknown }> = [];
    const { runHermesChatOnceWithMobileFileRoute } = await import("./runtime/hermes-runtime-chat-cli.js");
    const out = await runHermesChatOnceWithMobileFileRoute({
      sessionKey: "main",
      message: "run ls",
      gatewayId: "gw-hermes-cli",
      enableFileTransferRoute: false,
      context: {
        requestId: "hermes-cli-tool-close-1",
        gatewayId: "gw-hermes-cli",
        publishEvent: (evt) => {
          events.push(evt);
        },
      },
    });
    assert.match(out, /done/);
    const toolEvents = events
      .flatMap((entry) => ((entry.payload as { timelineEvents?: Array<Record<string, unknown>> })?.timelineEvents ?? []))
      .filter((evt) => evt.eventType === "tool.invocation.updated");
    assert.equal(toolEvents.some((evt) => evt.messageState === "streaming" && evt.runState === "active"), true);
    const lastTool = toolEvents.at(-1);
    assert.equal(lastTool?.messageState, "completed");
    assert.equal(lastTool?.runState, "inactive");
  } finally {
    restoreEnv("CLAWCONNECT_HERMES_SESSION_STORE", previousStore);
    restoreEnv("HERMES_BIN", previousBin);
    restoreEnv("HERMES_HOME", previousHermesHome);
    rmSync(root, { recursive: true, force: true });
  }
});
