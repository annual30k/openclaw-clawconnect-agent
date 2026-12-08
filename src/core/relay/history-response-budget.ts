/**
 * chat.history 响应的字节预算与传输瘦身。
 *
 * 背景：单个 history `res` 曾达到 5MB+，超过 Agent WebSocket 4MB 高水位后，任何并发小帧都会让
 * Agent 以 1013 relay_backpressure 主动断连；该 `res` 又进入可靠 outbox 被反复重放，形成闪断死循环。
 * 这里保证发往 Relay 的 history 页面始终落在固定字节预算内。
 */

/** 单个 chat.history 响应（序列化后 UTF-8 字节）上限，远低于 outbox 单条上限与 WebSocket 高水位。 */
export const RELAY_HISTORY_RESPONSE_MAX_BYTES = 1024 * 1024;

export const HISTORY_PAGE_TOO_LARGE_ERROR = "history_page_too_large";

export class HistoryPageTooLargeError extends Error {
  constructor(readonly byteLength: number, readonly maxBytes: number) {
    super(`${HISTORY_PAGE_TOO_LARGE_ERROR} bytes=${byteLength} maxBytes=${maxBytes} limit=1`);
    this.name = "HistoryPageTooLargeError";
  }
}

/**
 * 以确定性的方式缩小 `limit` 重读同一游标的页面，直到序列化体积落入预算。
 *
 * 复用调用方原有的分页实现而不是事后裁剪消息数组，从而让 hasMore / nextCursor / newestCursor
 * 与 timelineSnapshot 始终由同一套分页规则产出，不会出现游标与内容不一致。
 * 同一输入总是得到同一 limit 序列（只依赖页面体积），不依赖计时或到达顺序。
 * limit 已降到 1 仍超预算时显式失败，由调用方回复错误 res，绝不让超大帧进入传输层。
 */
export async function readHistoryPageWithinByteBudget<T>(options: {
  requestedLimit: number;
  read: (limit: number) => Promise<T>;
  measureBytes?: (page: T) => number;
  maxBytes?: number;
}): Promise<T> {
  const maxBytes = options.maxBytes ?? RELAY_HISTORY_RESPONSE_MAX_BYTES;
  const measureBytes = options.measureBytes ?? jsonByteLength;
  let limit = Math.max(1, Math.floor(options.requestedLimit));
  while (true) {
    const page = await options.read(limit);
    const byteLength = measureBytes(page);
    if (byteLength <= maxBytes) return page;
    if (limit === 1) throw new HistoryPageTooLargeError(byteLength, maxBytes);
    // 按体积比例收缩，并保证严格递减，最多 O(log limit) 次重读。
    const proportional = Math.floor((limit * maxBytes) / byteLength);
    limit = Math.max(1, Math.min(limit - 1, proportional));
  }
}

/**
 * Relay 只消费 history 响应中的 `timelineSnapshot`（见 relay-server host-snapshot-fetch）。
 * 存在 canonical snapshot 时去掉重复的 legacy 消息数组（`messages` / `items`），
 * 避免同一批消息在一帧里传输两到三份。
 */
export function compactHistoryResponseForRelay(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  const snapshot = record.timelineSnapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return payload;
  if (!("messages" in record) && !("items" in record)) return payload;
  const { messages: _messages, items: _items, ...compact } = record;
  return compact;
}

export function jsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
}
