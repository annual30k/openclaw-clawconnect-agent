import assert from "node:assert/strict";
import test from "node:test";

import {
  compactHistoryResponseForRelay,
  HistoryPageTooLargeError,
  jsonByteLength,
  readHistoryPageWithinByteBudget,
  RELAY_HISTORY_RESPONSE_MAX_BYTES,
} from "./history-response-budget.js";
import { RELIABLE_RELAY_OUTBOX_MAX_ENTRY_BYTES } from "./reliable-relay-outbox.js";

function pageOf(limit: number, bytesPerMessage: number): { messages: string[] } {
  return { messages: Array.from({ length: limit }, (_, index) => `${index}`.padEnd(bytesPerMessage, "m")) };
}

test("history byte budget leaves room inside a single reliable outbox entry", () => {
  assert.ok(RELAY_HISTORY_RESPONSE_MAX_BYTES < RELIABLE_RELAY_OUTBOX_MAX_ENTRY_BYTES);
});

test("a page within budget is read exactly once with the requested limit", async () => {
  const limits: number[] = [];
  const page = await readHistoryPageWithinByteBudget({
    requestedLimit: 100,
    maxBytes: 10_000,
    read: async (limit) => {
      limits.push(limit);
      return pageOf(limit, 10);
    },
  });
  assert.deepEqual(limits, [100]);
  assert.equal(page.messages.length, 100);
});

test("an oversized page shrinks the limit deterministically until it fits", async () => {
  const run = async (): Promise<number[]> => {
    const limits: number[] = [];
    const page = await readHistoryPageWithinByteBudget({
      requestedLimit: 100,
      maxBytes: 5_000,
      read: async (limit) => {
        limits.push(limit);
        return pageOf(limit, 200);
      },
    });
    assert.ok(jsonByteLength(page) <= 5_000);
    return limits;
  };
  const first = await run();
  assert.deepEqual(await run(), first, "the same input must always produce the same limit sequence");
  assert.equal(first[0], 100);
  for (let index = 1; index < first.length; index += 1) assert.ok(first[index]! < first[index - 1]!);
});

test("a single message over budget fails explicitly instead of producing an oversized frame", async () => {
  await assert.rejects(
    readHistoryPageWithinByteBudget({
      requestedLimit: 3,
      maxBytes: 100,
      read: async (limit) => pageOf(limit, 500),
    }),
    (error: unknown) => error instanceof HistoryPageTooLargeError && /^history_page_too_large /.test(error.message),
  );
});

test("compaction drops legacy message arrays only when a canonical snapshot is present", () => {
  const snapshot = { messages: [{ messageId: "m1" }], hasMore: false };
  assert.deepEqual(
    compactHistoryResponseForRelay({ sessionKey: "s", messages: [1], items: [1], hasMore: true, timelineSnapshot: snapshot }),
    { sessionKey: "s", hasMore: true, timelineSnapshot: snapshot },
  );
  const legacyOnly = { sessionKey: "s", messages: [1] };
  assert.equal(compactHistoryResponseForRelay(legacyOnly), legacyOnly);
  assert.equal(compactHistoryResponseForRelay("raw"), "raw");
});
