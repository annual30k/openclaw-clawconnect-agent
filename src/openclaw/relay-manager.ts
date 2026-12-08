import { WebSocket } from "ws";
import { OpenClawGatewayClient } from "./gateway-client.js";
import {
  bindRelayAbortSignal,
  buildRelayUrl,
  createRelayWebSocket,
  disconnectRelaySocketForRecovery,
  parseRelayFrame,
  sendRelayJson,
  sendRelayJsonWithWriteConfirmation,
  shouldRetryRelayClose,
  waitForRelaySocketDrain,
  type RelaySendResult,
} from "../core/relay/relay-server-connection.js";
import { handleLocalCommand } from "./handlers/local-handlers.js";
import { createOpenClawContextUsagePublisher } from "./relay/openclaw-context-usage-publisher.js";
import { handleProviderCommand } from "./handlers/provider-handlers.js";
import { handleOpenClawThinkingCommand } from "./handlers/thinking-handlers.js";
import {
  DEFAULT_GATEWAY_SESSION_DEFAULTS,
  contextUsageSnapshotFromSessionsList,
  canonicalizeRelayParams,
  canonicalizeSessionKey,
  extractGatewaySessionDefaults,
  type GatewaySessionDefaults,
} from "./relay/session-context.js";
import {
  appendUniqueSuffix,
  extractChatRole,
  extractChatText,
  normalizeChatEventPayload,
  normalizeChatState,
  withMessageText,
} from "../core/relay/chat-payload.js";
import {
  canonicalizeOpenClawGatewayHistoryResponse,
  extractHistoryMediaContent,
  extractExplicitParentMediaContent,
  extractHistoryOutcome,
  readOpenClawSourceCommitCursor,
  type OpenClawSourceCommitCursor,
  readOpenClawTranscriptChatHistory,
  withTimeout,
  type HistoryResponse,
} from "./relay/chat-history.js";
import { normalizeHistoryLimit } from "./relay/chat-history-normalizers.js";
import { watchOpenClawSourceCommit, type OpenClawSourceCommitWatcher } from "./relay/openclaw-source-commit-watcher.js";
import {
  compactHistoryResponseForRelay,
  readHistoryPageWithinByteBudget,
} from "../core/relay/history-response-budget.js";
import { createSourceCommitCheckpointClient } from "../core/relay/source-commit-checkpoint-client.js";
import {
  createSourceCommitPublishFlow,
  SOURCE_COMMIT_PAGE_LIMIT,
  sourceCommitDeliveryId,
} from "../core/relay/source-commit-publish-flow.js";
import {
  projectSourceCommitHistoryPages,
  projectSourceCommitRewrite,
  type SourceCommitProjectionBatch,
} from "./relay/source-commit-projection.js";
import { SourceRowFingerprints } from "./relay/source-row-fingerprints.js";
import { join } from "node:path";
import { resolveOpenClawStateDir } from "./runtime/openclaw-paths.js";
import { createSourceCommit, type SourceCommit } from "../core/relay/source-commit.js";
import { openClawAgentIdFromSessionKey } from "../core/relay/timeline-projection-v3.js";
import {
  OpenClawChatSendDedupeCoordinator,
} from "./relay/chat-send-dedupe-coordinator.js";
import {
  buildMobileAssistantDeltaPayload,
  buildMobileAssistantCompletedPayload,
  buildMobileAssistantErrorPayload,
  buildMobileAssistantFinalPayload,
} from "../core/relay/mobile-chat-run-bridge.js";
import {
  LatestSnapshotCoalescer,
  buildAssistantStreamSnapshotKey,
  type AssistantStreamEmitResult,
} from "../core/relay/assistant-stream-coalescer.js";
import { reliableRelayOutboxForGateway } from "../core/relay/reliable-relay-outbox-registry.js";
import {
  isValidRelayHello,
  reliableDeliveryModeFromRelayHello,
  RELAY_HELLO_NEGOTIATION_TIMEOUT_MS,
} from "../core/relay/reliable-delivery-protocol.js";
import {
  buildChatSendIdempotencyRequest,
  ChatSendIdempotencyGuard,
} from "../core/relay/chat-send-idempotency.js";
import { prepareChatSendParams } from "./relay/chat-send-attachments.js";
import {
  canonicalizeOpenClawAssistantMediaSidecarPayload,
  materializeOpenClawDisplayContentPayload,
} from "./relay/assistant-media-sidecar.js";
import {
  relayOutgoingMediaInHistoryResponse,
  relayOutgoingMediaInPayload,
} from "./relay/outgoing-media-relay.js";
import { prepareOpenClawVoiceInputCommand } from "./relay/openclaw-voice-input.js";
import { voiceInputSetupMessage } from "../core/relay/voice-input.js";
import type { FileUploadResult } from "../core/relay/file-upload.js";
import { buildRelayHelloMessage } from "./relay/relay-manager-hello.js";
import { shouldSuppressOpenClawHeartbeatChatEvent } from "./relay/openclaw-heartbeat-markers.js";
import { startRelayLivenessMonitor, type RelayLivenessMonitor } from "../core/relay/relay-liveness.js";
import { buildOpenClawHostRuntimeMetadata } from "../runtime-metadata.js";
import {
  CHAT_HISTORY_FETCH_TIMEOUT_MS,
  CHAT_HISTORY_MEDIA_ENRICHMENT_TIMEOUT_MS,
} from "./relay/relay-manager-history-timing.js";
import {
  canonicalizeOpenClawChatSendResult,
  normalizeOpenClawMobileRunId,
  openClawChatRunIdentities,
  resolveExplicitMobileRunIdFromChatPayload,
  restoreOpenClawProviderRunIdForCommand,
  type OpenClawChatRunIdentity,
} from "./relay/chat-run-identity.js";
import {
  markOpenClawActiveRunTerminal,
  recordOpenClawActiveRun,
  updateOpenClawActiveRunProviderId,
} from "./relay/openclaw-active-run-state.js";
import { publishOfficeSnapshot } from "./relay/relay-manager-office-events.js";
import type {
  OpenClawRelayFromServer,
  OpenClawRelayToServer,
  RelayManagerOptions,
} from "./relay/relay-manager-protocol.js";
import { enrichAgentsListWithIdentities } from "./relay/agent-identity-helpers.js";
export { buildRelayHelloMessage } from "./relay/relay-manager-hello.js";
export type { RelayHelloMessage, RelayManagerOptions } from "./relay/relay-manager-protocol.js";
import {
  buildEmptyHistoryPage,
  buildFinalPayloadFromHistoryOutcome,
  buildOpenClawGatewayHistoryParams,
  assistantHistoryReplyMessageId,
  assistantReplyMessageId,
  extractChatErrorMessage,
  extractChatLineage,
  hasHistoryCursor,
  mergeCanonicalChatPayload,
  mobileAssistantUsageFromPayload,
  mergeNonTextContentBlocks,
  nonTextContentBlocks,
  nonTextContentBlocksFromHistory,
  resolveChatPayloadSeq,
  resolveChatPayloadTimestamp,
} from "./relay/relay-manager-payload-helpers.js";

type OpenClawChatCommandExecution = {
  params: unknown;
  result: unknown;
  identity?: OpenClawChatRunIdentity;
};

type OpenClawAssistantSnapshot = {
  eventName: string;
  payload: unknown;
  publishOffice: boolean;
  userMessage?: string;
};

function hasCanonicalProjectionV3Snapshot(history: HistoryResponse | undefined): boolean {
  return history?.projectionVersion === 3
    && (history.timelineSnapshot?.messages ?? []).some((message) => message.projectionVersion === 3);
}

// 保留在连接实例之外，使 Relay WebSocket 断线重连后的同轮重投仍能复用终态结果。
const openClawChatSendIdempotency = new ChatSendIdempotencyGuard<OpenClawChatCommandExecution>();

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Connects to the cloud relay server and the local OpenClaw Gateway,
 * then bridges messages between them indefinitely.
 *
 * The gateway client runs for as long as this relay connection is alive.
 * Returns a Promise that resolves `true` (retry) when the relay server
 * connection closes.
 */
export async function runRelayManager(opts: RelayManagerOptions): Promise<boolean> {
  const wsUrl = buildRelayUrl(opts.relayServerUrl, opts.gatewayId, opts.relaySecret);
  const outboxLookup = reliableRelayOutboxForGateway(opts.gatewayId, {
    storageDirectory: opts.reliableOutboxStorageDirectory,
    relayIdentity: opts.relayServerUrl,
  });
  if (outboxLookup.status === "rejected") {
    console.error(`[relay] cannot start reliable delivery: ${outboxLookup.error.message}`);
    return true;
  }
  const deliveryOutbox = outboxLookup.outbox;

  return new Promise<boolean>((resolve) => {
    let relayWs: WebSocket;
    try {
      relayWs = createRelayWebSocket(wsUrl);
    } catch (err) {
      console.error("Failed to create relay WebSocket:", err);
      resolve(true);
      return;
    }

    bindRelayAbortSignal(relayWs, opts.signal);

    let gatewayClient: OpenClawGatewayClient | null = null;
    let sessionDefaults: GatewaySessionDefaults = { ...DEFAULT_GATEWAY_SESSION_DEFAULTS };
    const subscribedSessionMessageKeys = new Set<string>();
    const pendingSessionMessageSubscriptions = new Map<string, Promise<void>>();
    const sourceCommitWatchers = new Map<string, OpenClawSourceCommitWatcher>();
    // 每条 Relay 连接一个水位查询客户端：重连后源投影从 Relay 已落库的水位续传，
    // 只补断线期间的增量，不再把全部会话历史从零重放给 Relay。
    const sourceCommitCheckpoints = createSourceCommitCheckpointClient({
      send: (query) => sendRelayJson(relayWs, query).status === "sent",
    });
    // 源投影流控：至多一个投影帧在 Relay 队列中，命令响应不会被补齐流量挤到超时。
    let relayEventsAcknowledged = false;
    const sourceCommitPublishFlow = createSourceCommitPublishFlow({
      isAcknowledged: () => relayEventsAcknowledged,
    });
    const chatRunContexts = new Map<string, OpenClawChatRunIdentity>();
    const forwardedActiveLiveRuns = new Map<string, {
      canonicalRunId: string;
      sessionKey: string;
      snapshotKey?: string;
    }>();
    const chatSendDedupe = new OpenClawChatSendDedupeCoordinator(() => sessionDefaults);
    const outgoingMediaUploadCache = new Map<string, FileUploadResult>();
    let relayHelloNegotiated = false;
    let relayHelloTimer: ReturnType<typeof setTimeout> | undefined;
    let relayClosing = false;

    const trackForwardedActiveLiveRun = (
      providerRunId: string | undefined,
      canonicalRunId: string | undefined,
      sessionKey: string | undefined,
      snapshotKey?: string,
    ): void => {
      const normalizedProviderRunId = providerRunId?.trim();
      const normalizedCanonicalRunId = canonicalRunId?.trim() || normalizedProviderRunId;
      const normalizedSessionKey = sessionKey?.trim();
      if (!normalizedProviderRunId || !normalizedCanonicalRunId || !normalizedSessionKey) {
        return;
      }
      forwardedActiveLiveRuns.set(normalizedProviderRunId, {
        canonicalRunId: normalizedCanonicalRunId,
        sessionKey: normalizedSessionKey,
        ...(snapshotKey ? { snapshotKey } : {}),
      });
      while (forwardedActiveLiveRuns.size > 2048) {
        const oldest = forwardedActiveLiveRuns.keys().next().value as string | undefined;
        if (!oldest) break;
        forwardedActiveLiveRuns.delete(oldest);
      }
    };

    const forgetForwardedActiveLiveRun = (providerRunId: string | undefined): void => {
      const normalizedProviderRunId = providerRunId?.trim();
      if (normalizedProviderRunId) {
        forwardedActiveLiveRuns.delete(normalizedProviderRunId);
      }
    };

    const flushSilentLifecycleCloseForLiveRun = (
      providerRunId: string,
      fallbackSessionKey?: string,
      fallbackSnapshotKey?: string,
    ): void => {
      const tracked = forwardedActiveLiveRuns.get(providerRunId);
      if (!tracked) return;
      forwardedActiveLiveRuns.delete(providerRunId);
      const resolvedSessionKey = tracked.sessionKey || fallbackSessionKey;
      if (!resolvedSessionKey) return;
      const snapshotKey = fallbackSnapshotKey ?? tracked.snapshotKey;
      runAfterAssistantSnapshot(snapshotKey, true, async () => {
        await publishAndSendGatewayEvent(
          "chat",
          buildMobileAssistantCompletedPayload({
            run: { runId: tracked.canonicalRunId, sessionKey: resolvedSessionKey },
            includeTimelineEvents: true,
          }),
          false,
        );
        openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
      }, true);
    };

    const contextUsage = createOpenClawContextUsagePublisher({
      getGatewayClient: () => gatewayClient,
      getSessionDefaults: () => sessionDefaults,
      sendContextUsage: (payload) => {
        send({ type: "event", event: "context_usage", payload });
      },
    });

    const setChatRunContext = (providerRunId: string, context: OpenClawChatRunIdentity): void => {
      chatRunContexts.set(providerRunId, context);
      // Delivery-mirror terminals can arrive after the provider terminal. Keep
      // enough completed contexts for deterministic history reconciliation;
      // bound the map explicitly instead of using a timer as correctness.
      while (chatRunContexts.size > 2048) {
        const oldest = chatRunContexts.keys().next().value as string | undefined;
        if (!oldest) break;
        chatRunContexts.delete(oldest);
      }
    };

    const explicitOpenClawSessionKey = (rawSessionKey: string): string => {
      const canonical = canonicalizeSessionKey(rawSessionKey, sessionDefaults);
      const normalized = typeof canonical === "string" ? canonical.trim() : "";
      if (normalized === "main") {
        return `agent:${sessionDefaults.defaultAgentId ?? "main"}:${sessionDefaults.mainKey || "main"}`;
      }
      return normalized || rawSessionKey.trim();
    };

    const ensureSessionMessagesSubscribed = async (sessionKey: string): Promise<void> => {
      const key = explicitOpenClawSessionKey(sessionKey);
      if (!key) {
        throw new Error("cannot subscribe to an empty OpenClaw session key");
      }
      if (subscribedSessionMessageKeys.has(key)) {
        return;
      }
      const pending = pendingSessionMessageSubscriptions.get(key);
      if (pending) {
        return pending;
      }
      const client = gatewayClient;
      if (!client) {
        throw new Error("gateway not connected");
      }

      const subscription = client.request("sessions.messages.subscribe", { key })
        .then(() => {
          // Subscriptions belong to the current Gateway connection. Do not let a
          // response from a closing connection mark the replacement as ready.
          if (gatewayClient === client) {
            subscribedSessionMessageKeys.add(key);
          }
        })
        .finally(() => {
          if (pendingSessionMessageSubscriptions.get(key) === subscription) {
            pendingSessionMessageSubscriptions.delete(key);
          }
        });
      pendingSessionMessageSubscriptions.set(key, subscription);
      return subscription;
    };

    const refreshSessionDefaults = async (): Promise<void> => {
      if (!gatewayClient) {
        return;
      }
      try {
        const payload = await gatewayClient.request("config.get", {});
        const nextDefaults = extractGatewaySessionDefaults(payload);
        if (nextDefaults) {
          sessionDefaults = nextDefaults;
        }
        // 把宿主的默认 agent 告诉 Relay：会话键的别名折叠只能以宿主配置为准。
        send({
          type: "session_defaults",
          ...(sessionDefaults.defaultAgentId ? { defaultAgentId: sessionDefaults.defaultAgentId } : {}),
          mainSessionKey: sessionDefaults.mainSessionKey,
        });
        await ensureSessionMessagesSubscribed(sessionDefaults.mainSessionKey);
        // 启动/重连时按 Relay 已落库的水位续传：Relay 从未投影过的作用域从零补齐一次，
        // 已有水位的作用域只补断线期间的增量。移动端更早的历史由 history 分页按需拉取。
        ensureSourceCommitWatcher(sessionDefaults.mainSessionKey);
        const sessionsPayload = await gatewayClient.request("sessions.list", {
          limit: 100,
          includeGlobal: true,
          includeUnknown: true,
        });
        const sessionRecords = sessionsPayload && typeof sessionsPayload === "object" && !Array.isArray(sessionsPayload)
          ? (sessionsPayload as { sessions?: unknown }).sessions
          : undefined;
        let publishedAny = false;
        for (const session of Array.isArray(sessionRecords) ? sessionRecords : []) {
          const sessionKey = session && typeof session === "object" && !Array.isArray(session)
            ? (session as { key?: unknown }).key
            : undefined;
          if (typeof sessionKey !== "string" || !sessionKey.trim()) continue;
          if (/(?:^|:)dashboard:/i.test(sessionKey)) continue;
          // Cron jobs can target an agent session other than the default one.
          // Subscribe each known session so their finished replies travel through
          // the same ClawConnect → Relay realtime path as an interactive chat.
          await ensureSessionMessagesSubscribed(sessionKey);
          ensureSourceCommitWatcher(sessionKey);
          const snapshot = contextUsageSnapshotFromSessionsList(sessionsPayload, sessionKey, sessionDefaults);
          if (!snapshot) continue;
          contextUsage.emit(snapshot, true);
          publishedAny = true;
        }
        if (!publishedAny) {
          contextUsage.scheduleRefresh(sessionDefaults.mainSessionKey, 50, true);
        }
      } catch (err) {
        console.warn(`[relay] failed to load session defaults: ${String(err)}`);
      }
    };

    let lastBackpressureWarningAt = 0;
    function queueReliable(msg: OpenClawRelayToServer): AssistantStreamEmitResult | undefined {
      const enqueue = deliveryOutbox.enqueueIfReliable(msg);
      if (enqueue.status === "not_reliable") return undefined;
      if (enqueue.status === "accepted") return { status: "delivered" };
      console.error(`[relay] reliable frame rejected reason=${enqueue.reason}: ${enqueue.error.message}`);
      // 超大单帧与连接健康无关，断连重连只会重复同一失败；其余拒绝原因说明本连接/存储不可用。
      if (enqueue.reason !== "entry_too_large") disconnectRelaySocketForRecovery(relayWs, "reliable_outbox_overload");
      return { status: "retryable", error: enqueue.error };
    }

    function reportSendResult(result: RelaySendResult): void {
      if (result.status === "backpressure_skipped" && Date.now() - lastBackpressureWarningAt >= 10_000) {
        lastBackpressureWarningAt = Date.now();
        console.warn(`[relay] stream snapshot skipped under backpressure buffered=${result.bufferedAmount} projected=${result.projectedBufferedAmount}`);
      } else if (result.status === "backpressure_disconnected") {
        console.warn(`[relay] disconnected saturated WebSocket buffered=${result.bufferedAmount} projected=${result.projectedBufferedAmount}`);
      } else if (result.status === "socket_not_open" || result.status === "send_failed") {
        console.warn(`[relay] best-effort frame not sent status=${result.status}`);
      }
    }

    function send(msg: OpenClawRelayToServer): AssistantStreamEmitResult {
      const reliable = queueReliable(msg);
      if (reliable) return reliable;
      const result = sendRelayJson(relayWs, msg, undefined, (error) => {
        if (error) console.warn(`[relay] WebSocket write failed: ${error.message}`);
      });
      reportSendResult(result);
      return result.status === "sent"
        ? { status: "delivered" }
        : { status: "retryable", error: result.error ?? new Error(`relay_send_${result.status}`) };
    }

    async function sendWithWriteConfirmation(
      msg: OpenClawRelayToServer,
    ): Promise<AssistantStreamEmitResult> {
      const reliable = queueReliable(msg);
      if (reliable) return reliable;
      const result = await sendRelayJsonWithWriteConfirmation(relayWs, msg);
      reportSendResult(result);
      return result.status === "sent"
        ? { status: "delivered" }
        : { status: "retryable", error: result.error ?? new Error(`relay_send_${result.status}`) };
    }

    async function publishAndSendGatewayEvent(
      eventName: string,
      payload: unknown,
      publishOffice: boolean,
      userMessage?: string,
    ): Promise<void>;
    async function publishAndSendGatewayEvent(
      eventName: string,
      payload: unknown,
      publishOffice: boolean,
      userMessage: string | undefined,
      confirmWrite: true,
      deliveryId?: string,
    ): Promise<AssistantStreamEmitResult>;
    async function publishAndSendGatewayEvent(
      eventName: string,
      payload: unknown,
      publishOffice: boolean,
      userMessage?: string,
      confirmWrite = false,
      deliveryId?: string,
    ): Promise<void | AssistantStreamEmitResult> {
      let outgoingPayload = payload;
      if (eventName === "chat") {
        try {
          outgoingPayload = await relayOutgoingMediaInPayload(payload, {
            relayServerUrl: opts.relayServerUrl,
            relaySecret: opts.relaySecret,
            gatewayId: opts.gatewayId,
            senderDisplayName: "OpenClaw",
            cache: outgoingMediaUploadCache,
            userMessage,
            waitForOutgoingMediaRecord: true,
            sessionDefaults,
          });
        } catch (error) {
          if (!hasCanonicalTerminalTimeline(payload)) throw error;
          // The answer is already complete. Attachment enrichment must not keep
          // the canonical terminal outside the ACK-backed outbox during a Relay
          // disconnect; replay the original terminal and let history/file flows
          // reconcile any media separately.
          console.warn(`[relay] terminal media enrichment failed; sending canonical terminal without enrichment: ${String(error)}`);
          outgoingPayload = payload;
        }
      }
      if (publishOffice) {
        publishOfficeSnapshot(send, eventName, outgoingPayload);
      }
      const message: OpenClawRelayToServer = {
        type: "event",
        event: eventName,
        payload: outgoingPayload,
        ...(deliveryId ? { deliveryId } : {}),
      };
      if (confirmWrite) return sendWithWriteConfirmation(message);
      send(message);
    }

    const assistantSnapshots = new LatestSnapshotCoalescer<string, OpenClawAssistantSnapshot>({
      emit: (_key, snapshot) => {
        const publishOffice = snapshot.publishOffice;
        snapshot.publishOffice = false;
        return publishAndSendGatewayEvent(
          snapshot.eventName,
          snapshot.payload,
          publishOffice,
          snapshot.userMessage,
          true,
        );
      },
      onError: (error, key) => {
        console.warn(`[relay] assistant snapshot publish failed key=${key}: ${String(error)}`);
      },
    });

    const assistantSnapshotKey = (
      runId: string | undefined,
      sessionKey: string | undefined,
      messageId?: string,
    ): string | undefined => {
      if (!runId?.trim() || !sessionKey?.trim()) {
        return undefined;
      }
      return buildAssistantStreamSnapshotKey({
        sessionKey,
        runId,
        ...(messageId ? { messageId } : { messageId: `assistant-${runId}` }),
      });
    };

    const runAfterAssistantSnapshot = (
      key: string | undefined,
      close: boolean,
      operation: () => void | Promise<void>,
      releaseClosed = false,
    ): void => {
      let result: void | Promise<void>;
      try {
        result = key
          ? close
            ? assistantSnapshots.closeAfterFlush(key, operation)
            : assistantSnapshots.flushThen(key, operation)
          : operation();
      } catch (error) {
        console.warn(`[relay] ordered gateway event publish failed: ${String(error)}`);
        return;
      }
      void Promise.resolve(result)
        .catch((error) => {
          console.warn(`[relay] ordered gateway event publish failed: ${String(error)}`);
        })
        .finally(() => {
          if (key && close && releaseClosed) assistantSnapshots.releaseClosed(key);
        });
    };

    const snapshotKeyForGatewayPayload = (payload: unknown): string | undefined => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return undefined;
      }
      const record = payload as Record<string, unknown>;
      const providerRunId = typeof record.runId === "string" && record.runId.trim()
        ? record.runId.trim()
        : undefined;
      const explicitCanonicalRunId = resolveExplicitMobileRunIdFromChatPayload(payload);
      const runContext = providerRunId
        ? chatRunContexts.get(providerRunId) ?? openClawChatRunIdentities.resolve(opts.gatewayId, providerRunId)
        : undefined;
      const runId = runContext?.canonicalRunId ?? explicitCanonicalRunId ?? providerRunId;
      const sessionKey = typeof record.sessionKey === "string" && record.sessionKey.trim()
        ? record.sessionKey.trim()
        : runContext?.sessionKey;
      return assistantSnapshotKey(runId, sessionKey, runId ? assistantReplyMessageId(payload, runId) : undefined);
    };

    async function relayOutgoingMediaForResponse(method: string, payload: unknown): Promise<unknown> {
      if (method !== "chat.history") {
        return payload;
      }
      return relayOutgoingMediaInHistoryResponse(payload, {
        relayServerUrl: opts.relayServerUrl,
        relaySecret: opts.relaySecret,
        gatewayId: opts.gatewayId,
        senderDisplayName: "OpenClaw",
        cache: outgoingMediaUploadCache,
        sessionDefaults,
      });
    }

    async function requestChatHistoryFromClawConnect(params: unknown): Promise<HistoryResponse> {
      // Relay-owned history reads opt into the v3 projection contract. The
      // public legacy helper remains v2-compatible for older callers during
      // rollout; every confirmed row consumed by this manager is v3.
      const projectionParams: Record<string, unknown> = params && typeof params === "object" && !Array.isArray(params)
        ? {
            ...(params as Record<string, unknown>),
            projectionVersion: 3 as const,
            projectionGatewayId: opts.gatewayId,
          }
        : { projectionVersion: 3 as const, projectionGatewayId: opts.gatewayId };
      try {
        await chatSendDedupe.dedupePendingForSession(projectionParams);
        const transcriptHistory = await readOpenClawTranscriptChatHistory(projectionParams, sessionDefaults);
        if (transcriptHistory) {
          return transcriptHistory;
        }
      } catch (err) {
        console.warn(`[relay] transcript chat.history unavailable: ${String(err)}`);
      }

      if (hasHistoryCursor(params)) {
        return buildEmptyHistoryPage(projectionParams, sessionDefaults);
      }
      if (!gatewayClient) {
        throw new Error("gateway not connected");
      }
      const gatewayHistoryParams: Record<string, unknown> = buildOpenClawGatewayHistoryParams(params, sessionDefaults);
      const history = await gatewayClient.request<HistoryResponse>(
        "chat.history",
        gatewayHistoryParams,
      );
      return canonicalizeOpenClawGatewayHistoryResponse(history, {
        sessionKey: String(gatewayHistoryParams.sessionKey),
        projectionVersion: 3,
        projectionGatewayId: opts.gatewayId,
        sessionDefaults,
      });
    }

    /**
     * 发往 Relay 的 chat.history 响应：先外链化媒体、去掉 legacy 重复数组，
     * 再按字节预算确定性缩小 limit，保证单帧不会撑爆 WebSocket 高水位与可靠 outbox。
     */
    async function readRelayChatHistoryResponse(params: unknown): Promise<unknown> {
      const paramsRecord: Record<string, unknown> = params && typeof params === "object" && !Array.isArray(params)
        ? params as Record<string, unknown>
        : {};
      return readHistoryPageWithinByteBudget({
        requestedLimit: normalizeHistoryLimit(paramsRecord.limit),
        read: async (limit) => compactHistoryResponseForRelay(await relayOutgoingMediaForResponse(
          "chat.history",
          await requestChatHistoryFromClawConnect({ ...paramsRecord, limit }),
        )),
      });
    }

    const ensureSourceCommitWatcher = (sessionKey: string): void => {
      const normalizedSessionKey = explicitOpenClawSessionKey(sessionKey);
      if (!normalizedSessionKey) return;
      const key = `${opts.gatewayId}\u0000${normalizedSessionKey}`;
      if (sourceCommitWatchers.has(key)) return;
      const agentId = openClawAgentIdFromSessionKey(normalizedSessionKey);
      const databasePath = join(
        resolveOpenClawStateDir(),
        "agents",
        agentId,
        "agent",
        "openclaw-agent.sqlite",
      );
      const fingerprints = new SourceRowFingerprints();
      const readPage = (cursorSeq: number) => withTimeout(
        requestChatHistoryFromClawConnect({
          sessionKey: normalizedSessionKey,
          limit: SOURCE_COMMIT_PAGE_LIMIT,
          cursor: `seq:${cursorSeq}`,
          direction: "newer",
        }),
        CHAT_HISTORY_FETCH_TIMEOUT_MS,
        "source commit history reconciliation",
      );
      // 与手机拉取 history 走同一媒体处理（共用上传缓存，同一附件得到同一文件）。
      const relayMedia = async (page: HistoryResponse) => await relayOutgoingMediaForResponse("chat.history", page) as HistoryResponse;
      const publish = ({ sourceCommit: pageSourceCommit, events }: SourceCommitProjectionBatch) => sourceCommitPublishFlow.publish(
        sourceCommitDeliveryId(pageSourceCommit, events.map((event) => event.eventId)),
        async (deliveryId) => {
          await waitForRelaySocketDrain(relayWs, 256 * 1024);
          const deliveryResult = await publishAndSendGatewayEvent(
            "chat",
            {
              state: "source_commit",
              sessionKey: normalizedSessionKey,
              sourceCommit: pageSourceCommit,
              timelineEvents: events,
            },
            true,
            undefined,
            true,
            deliveryId,
          );
          if (deliveryResult?.status === "retryable") {
            throw deliveryResult.error;
          }
        },
      );
      const watcher = watchOpenClawSourceCommit<OpenClawSourceCommitCursor>({
        databasePath,
        resolveInitialWatermark: (cursor) => sourceCommitCheckpoints.resolveWatermark(createSourceCommit(cursor)),
        readCursor: () => readOpenClawSourceCommitCursor({
          sessionKey: normalizedSessionKey,
          projectionVersion: 3,
          projectionGatewayId: opts.gatewayId,
        }, sessionDefaults),
        onCommit: async (cursor, previousCommittedThroughSeq) => {
          await projectSourceCommitHistoryPages({
            // 改写代号只用于本地触发重投，不随 sourceCommit 发给 Relay。
            sourceCommit: createSourceCommit(cursor),
            previousCommittedThroughSeq,
            readPage,
            relayMedia,
            fingerprints,
            publish,
          });
        },
        // OpenClaw 先提交最终回复，再把托管图片原地补写进同一行（seq 不变、改写代号变化）；
        // 重投内容变化的行，图片无需刷新即可出现。
        rewriteGenerationOf: (cursor) => cursor.rewriteGeneration,
        onRewrite: async (cursor) => {
          await projectSourceCommitRewrite({
            sourceCommit: createSourceCommit(cursor),
            readPage,
            relayMedia,
            fingerprints,
            publish,
          });
        },
        onError: (error) => {
          console.warn(`[relay] source commit reconciliation failed session=${normalizedSessionKey}: ${String(error)}`);
        },
      });
      sourceCommitWatchers.set(key, watcher);
    };

    let livenessMonitor: RelayLivenessMonitor | undefined;
    relayWs.on("open", () => {
      console.log(`Connected to relay server (gatewayId=${opts.gatewayId})`);
      opts.onConnected?.();
      livenessMonitor = startRelayLivenessMonitor(relayWs, {
        pingIntervalMs: opts.relayLivenessPingIntervalMs,
        timeoutMs: opts.relayLivenessTimeoutMs,
        onTimeout: (idleMs) => console.warn(`[relay] no frame from Relay for ${idleMs}ms; terminating half-open socket`),
      });
      const runtimeMetadata = buildOpenClawHostRuntimeMetadata();
      console.log(`[relay] ClawConnect Agent ${runtimeMetadata.agentVersion}; live events=timeline-delta,tool-lifecycle`);
      send(
        buildRelayHelloMessage({
          platform: runtimeMetadata.platform,
          agentVersion: runtimeMetadata.agentVersion,
          capabilities: runtimeMetadata.capabilities,
        }),
      );
      relayHelloTimer = setTimeout(() => {
        if (relayHelloNegotiated) return;
        console.warn("[relay] Relay hello negotiation timed out; reconnecting without protocol downgrade");
        disconnectRelaySocketForRecovery(relayWs, "relay_hello_timeout");
      }, opts.relayHelloTimeoutMs ?? RELAY_HELLO_NEGOTIATION_TIMEOUT_MS);
      relayHelloTimer.unref?.();

      // Start the persistent gateway connection as soon as we're connected
      // to the relay server. Its lifetime is tied to this relay session.
      gatewayClient = new OpenClawGatewayClient({
        url: opts.gatewayUrl,
        token: opts.gatewayToken,
        password: opts.gatewayPassword,

        onConnected: () => {
          console.log("Gateway connected.");
          send({ type: "gateway_connected" });
          publishOfficeSnapshot(send, "gateway_connected", {
            sessionKey: sessionDefaults.mainSessionKey,
          });
          void refreshSessionDefaults();
        },

        onDisconnected: (reason) => {
          console.log(`Gateway disconnected: ${reason}`);
          subscribedSessionMessageKeys.clear();
          pendingSessionMessageSubscriptions.clear();
          chatRunContexts.clear();
          if (relayClosing) {
            // Relay WS teardown calls gatewayClient.stop(); keep module-level run
            // identities/text intact across Relay reconnects instead of flushing
            // premature completion frames to an already closed socket.
            forwardedActiveLiveRuns.clear();
            return;
          }
          for (const providerRunId of Array.from(forwardedActiveLiveRuns.keys())) {
            flushSilentLifecycleCloseForLiveRun(providerRunId);
          }
          send({ type: "gateway_disconnected", reason });
          publishOfficeSnapshot(send, "gateway_disconnected", {
            reason,
          });
        },

        onEvent: (event, payload) => {
          if (event === "session.message") {
            // OpenClaw emits this subscription event after the transcript
            // append has committed. It is the primary wake-up for source
            // reconciliation; SQLite notifications and the low-frequency
            // anti-entropy scan remain recovery paths for dropped events.
            const record = payload && typeof payload === "object" && !Array.isArray(payload)
              ? payload as Record<string, unknown>
              : undefined;
            const rawSessionKey = typeof record?.sessionKey === "string"
              ? record.sessionKey.trim()
              : "";
            if (rawSessionKey) {
              const sessionKey = canonicalizeSessionKey(rawSessionKey, sessionDefaults);
              if (typeof sessionKey === "string" && sessionKey.trim()) {
                ensureSourceCommitWatcher(sessionKey);
                sourceCommitWatchers.get(`${opts.gatewayId}\u0000${sessionKey.trim()}`)?.notify();
              }
            }
            return;
          }
          const normalizedPayload = event === "chat"
            ? materializeOpenClawDisplayContentPayload(
                canonicalizeOpenClawAssistantMediaSidecarPayload(normalizeChatEventPayload(payload)),
              )
            : payload;
          const shouldPublishOffice = event === "chat" || event === "agent" || event === "context_usage";
          if (event === "chat") {
            const p = normalizedPayload as { sessionKey?: string; runId?: string };
            const state = normalizeChatState(normalizedPayload);
            const providerRunId = typeof p?.runId === "string" ? p.runId.trim() : "";
            const isStreamingState = state === "delta" || state === "streaming" || state === "in_progress";
            const isTerminalState = state === "final" || state === "error" || state === "failed" || state === "fail" || state === "aborted";
            const sessionKey = typeof p?.sessionKey === "string" && p.sessionKey.trim().length > 0 ? p.sessionKey.trim() : undefined;
            const explicitCanonicalRunId = resolveExplicitMobileRunIdFromChatPayload(normalizedPayload);
            const currentText = extractChatText(normalizedPayload);
            const role = extractChatRole(normalizedPayload);
            let runContext = providerRunId
              ? chatRunContexts.get(providerRunId) ?? openClawChatRunIdentities.resolve(opts.gatewayId, providerRunId)
              : undefined;
            // Event-only registration is safe only after the provider proves
            // assistant provenance. A roleless terminal may contain a user
            // echo or an unrelated provider event and must not create a run
            // context from its text/session fields.
            if (!runContext && providerRunId && sessionKey && role === "assistant") {
              runContext = {
                gatewayId: opts.gatewayId,
                providerRunId,
                canonicalRunId: explicitCanonicalRunId ?? providerRunId,
                sessionKey,
              };
              openClawChatRunIdentities.ensure(runContext);
              setChatRunContext(providerRunId, runContext);
            }
            if (providerRunId && isTerminalState) {
              openClawChatRunIdentities.markTerminal(opts.gatewayId, providerRunId);
            }
            const canonicalRunId = runContext?.canonicalRunId ?? explicitCanonicalRunId ?? providerRunId;
            const resolvedSessionKey = sessionKey ?? runContext?.sessionKey;
            if (isTerminalState && runContext && canonicalRunId && resolvedSessionKey) {
              void markOpenClawActiveRunTerminal({
                gatewayId: opts.gatewayId,
                sessionKey: resolvedSessionKey,
                sourceRunId: canonicalRunId,
              }).catch((error) => {
                console.warn(`[relay] failed to mark OpenClaw run terminal: ${String(error)}`);
              });
            }
            const replyMessageId = role === "assistant" && canonicalRunId
              ? assistantReplyMessageId(normalizedPayload, canonicalRunId)
              : undefined;
            const chatLineage = extractChatLineage(normalizedPayload);
            const runSnapshotKey = assistantSnapshotKey(canonicalRunId, resolvedSessionKey, replyMessageId);
            // OpenClaw's message tool may emit several independent assistant
            // replies after a provider-level terminal snapshot. Keep filtering
            // late stream deltas for the run-level text reply, but let a reply
            // with its own upstream message/tool/media identity through.
            if (
              providerRunId
              && isStreamingState
              && openClawChatRunIdentities.isTerminal(opts.gatewayId, providerRunId)
              && !replyMessageId
            ) {
              return;
            }
            // 心跳判定与历史投影共用同一组精确标记：纯确认才隐藏，
            // 心跳轮次里的真实告警 final 必须和历史一样对移动端可见。
            if (shouldSuppressOpenClawHeartbeatChatEvent({
              promptText: runContext?.promptText,
              assistantText: currentText,
              chatState: state,
            })) {
              if (providerRunId && isTerminalState) {
                if (forwardedActiveLiveRuns.has(providerRunId)) {
                  // 若该心跳轮次此前已经转发过 agent 工具事件或流式 delta，隐藏纯确认 final
                  // 前必须给 Relay 补发 run.completed，避免主会话长期残留 active 状态。
                  flushSilentLifecycleCloseForLiveRun(providerRunId, resolvedSessionKey, runSnapshotKey);
                } else {
                  openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
                }
                chatRunContexts.delete(providerRunId);
              }
              if (!isTerminalState && runSnapshotKey) {
                assistantSnapshots.clear(runSnapshotKey);
              }
              return;
            }
            // A roleless error/abort is still a terminal lifecycle signal when
            // it belongs to a previously registered provider run or an agent
            // tool stream already forwarded to Relay. Its identity comes from
            // that run state; never infer it from the payload text.
            if (role !== "assistant") {
              if (role === "user") {
                return;
              }
              const trackedLiveRun = providerRunId ? forwardedActiveLiveRuns.get(providerRunId) : undefined;
              const effectiveCanonicalRunId = runContext?.canonicalRunId
                ?? trackedLiveRun?.canonicalRunId
                ?? (trackedLiveRun ? canonicalRunId : undefined);
              const effectiveSessionKey = resolvedSessionKey ?? trackedLiveRun?.sessionKey;
              if ((!runContext && !trackedLiveRun) || !providerRunId || !effectiveCanonicalRunId || !effectiveSessionKey) {
                return;
              }
              if (state === "error" || state === "failed" || state === "fail" || state === "aborted") {
                forgetForwardedActiveLiveRun(providerRunId);
                chatSendDedupe.scheduleForRun(providerRunId, 100);
                chatRunContexts.delete(providerRunId);
                runAfterAssistantSnapshot(runSnapshotKey, true, async () => {
                  await publishAndSendGatewayEvent(
                    event,
                    mergeCanonicalChatPayload(
                      normalizedPayload,
                      buildMobileAssistantErrorPayload({
                        run: { runId: effectiveCanonicalRunId, sessionKey: effectiveSessionKey },
                        errorMessage: extractChatErrorMessage(normalizedPayload),
                        includeTimelineEvents: true,
                      }),
                    ),
                    shouldPublishOffice,
                    runContext?.promptText,
                  );
                  openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
                }, true);
                return;
              }
              if (state === "final" && !currentText) {
                forgetForwardedActiveLiveRun(providerRunId);
                chatRunContexts.delete(providerRunId);
                const lifecyclePayload = lifecycleOnlyChatPayload(normalizedPayload);
                runAfterAssistantSnapshot(runSnapshotKey, true, async () => {
                  await publishAndSendGatewayEvent(
                    event,
                    mergeCanonicalChatPayload(
                      lifecyclePayload,
                      buildMobileAssistantCompletedPayload({
                        run: { runId: effectiveCanonicalRunId, sessionKey: effectiveSessionKey },
                        includeTimelineEvents: true,
                      }),
                    ),
                    shouldPublishOffice,
                    runContext?.promptText,
                  );
                  openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
                }, true);
              }
              return;
            }
            let realtimePayload = providerRunId && canonicalRunId && canonicalRunId !== providerRunId
              ? {
                  ...(normalizedPayload as Record<string, unknown>),
                  runId: canonicalRunId,
                  ...(resolvedSessionKey ? { sessionKey: resolvedSessionKey } : {}),
                }
              : normalizedPayload;

            if (providerRunId) {
              if (state === "final" || state === "error" || state === "failed" || state === "fail" || state === "aborted") {
                chatSendDedupe.scheduleForRun(providerRunId, 100);
              }
              if (state === "delta" || state === "streaming" || state === "in_progress") {
                const previousText = openClawChatRunIdentities.accumulatedText(opts.gatewayId, providerRunId);
                const bufferedText = appendUniqueSuffix(previousText, currentText);
                openClawChatRunIdentities.setAccumulatedText(opts.gatewayId, providerRunId, bufferedText);
                if (role === "assistant" && bufferedText.trim()) {
                  realtimePayload = resolvedSessionKey
                    ? mergeCanonicalChatPayload(
                        normalizedPayload,
                        buildMobileAssistantDeltaPayload({
                          run: { runId: canonicalRunId, sessionKey: resolvedSessionKey },
                          seq: resolveChatPayloadSeq(normalizedPayload),
                          timestampMs: resolveChatPayloadTimestamp(normalizedPayload),
                          delta: bufferedText,
                          ...chatLineage,
                          includeTimelineEvents: true,
                        }),
                      )
                    : withMessageText(normalizedPayload, bufferedText);
                }
              } else if (state === "error" || state === "failed" || state === "fail" || state === "aborted") {
                if (role === "assistant" && resolvedSessionKey) {
                  realtimePayload = mergeCanonicalChatPayload(
                    normalizedPayload,
                    buildMobileAssistantErrorPayload({
                      run: { runId: canonicalRunId, sessionKey: resolvedSessionKey },
                      errorMessage: extractChatErrorMessage(normalizedPayload),
                      includeTimelineEvents: true,
                    }),
                  );
                }
              }
            }

            if (
              runSnapshotKey &&
              role === "assistant" &&
              (state === "delta" || state === "streaming" || state === "in_progress") &&
              extractChatText(realtimePayload).trim()
            ) {
              trackForwardedActiveLiveRun(providerRunId, canonicalRunId, resolvedSessionKey, runSnapshotKey);
              assistantSnapshots.schedule(runSnapshotKey, {
                eventName: event,
                payload: realtimePayload,
                publishOffice: shouldPublishOffice,
                userMessage: runContext?.promptText,
              });
              return;
            }

            if (state === "final" && resolvedSessionKey && role === "assistant") {
              contextUsage.scheduleRefresh(resolvedSessionKey, 450);
              const bufferedText = providerRunId
                ? openClawChatRunIdentities.accumulatedText(opts.gatewayId, providerRunId)
                : "";
              const resolvedText = appendUniqueSuffix(bufferedText, currentText);
              if (resolvedText.trim() && !isOpenClawMediaDisplayPlaceholder(resolvedText)) {
                // A provider-level terminal without a reply identity stays
                // open for later text-only delivery terminals. Each such
                // terminal re-reads the current turn history and reconciles
                // the canonical media snapshot deterministically.
                runAfterAssistantSnapshot(runSnapshotKey, Boolean(replyMessageId), async () => {
                  let outgoingPayload: unknown;
                  const directContentBlocks = nonTextContentBlocks(normalizedPayload);
                  if (providerRunId && runContext) {
                    try {
                      const history = await withTimeout(
                        requestChatHistoryFromClawConnect({ sessionKey: resolvedSessionKey, limit: 10 }),
                        CHAT_HISTORY_MEDIA_ENRICHMENT_TIMEOUT_MS,
                        "chat.history media enrichment",
                      );
                      let outcome = extractHistoryOutcome(history, runContext, currentText);
                      // A message-tool delivery can reach the gateway as a
                      // text-only terminal before OpenClaw commits its
                      // display-media projection. Always inspect the whole
                      // matched turn, not just the selected outcome row, so
                      // either a direct image or a later delivery row can
                      // keep the terminal media-complete.
                      let historyContentBlocks = outcome?.kind === "final"
                        ? hasCanonicalProjectionV3Snapshot(history)
                          ? mergeNonTextContentBlocks(
                              nonTextContentBlocksFromHistory(outcome.message),
                              extractExplicitParentMediaContent(history, outcome.message),
                            )
                          : extractHistoryMediaContent(history, runContext)
                        : [];
                      if (outcome?.kind === "final" && historyContentBlocks.length > 0) {
                        // A text terminal is not guaranteed to carry the
                        // message-tool identity. Recover it from the stable
                        // transcript delivery row before building timeline
                        // events; otherwise every sidecar in the run is
                        // projected onto assistant-${runId}.
                        const historyReplyMessageId = assistantHistoryReplyMessageId(
                          outcome.message,
                          canonicalRunId,
                        );
                        const mergedContentBlocks = mergeNonTextContentBlocks(
                          directContentBlocks,
                          historyContentBlocks,
                        );
                        const basePayload = mergeCanonicalChatPayload(
                          normalizedPayload,
                          buildMobileAssistantFinalPayload({
                            run: { runId: canonicalRunId, sessionKey: resolvedSessionKey },
                            text: resolvedText,
                            contentBlocks: mergedContentBlocks,
                            ...chatLineage,
                            ...((replyMessageId ?? historyReplyMessageId)
                              ? { messageId: replyMessageId ?? historyReplyMessageId }
                              : {}),
                            includeTimelineEvents: true,
                            ...mobileAssistantUsageFromPayload(normalizedPayload),
                          }),
                        );
                        outgoingPayload = buildFinalPayloadFromHistoryOutcome(
                          basePayload,
                          outcome,
                          [{ type: "text", text: outcome.text }, ...mergedContentBlocks],
                        );
                      }
                    } catch (error) {
                      // Media enrichment is opportunistic. The final text event
                      // must still reach the client when history is unavailable.
                      console.warn(`[relay] terminal media history enrichment skipped: ${String(error)}`);
                    }
                  }
                  if (outgoingPayload === undefined) {
                    outgoingPayload = providerRunId
                      ? mergeCanonicalChatPayload(
                          normalizedPayload,
                          buildMobileAssistantFinalPayload({
                            run: { runId: canonicalRunId, sessionKey: resolvedSessionKey },
                            text: resolvedText,
                            contentBlocks: directContentBlocks,
                            ...chatLineage,
                            ...(replyMessageId ? { messageId: replyMessageId } : {}),
                            includeTimelineEvents: true,
                            ...mobileAssistantUsageFromPayload(normalizedPayload),
                          }),
                        )
                      : withMessageText(normalizedPayload, resolvedText);
                  }
                  forgetForwardedActiveLiveRun(providerRunId);
                  await publishAndSendGatewayEvent(event, outgoingPayload, shouldPublishOffice, runContext?.promptText);
                  if (providerRunId) {
                    openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
                  }
                }, Boolean(providerRunId));
                return;
              }

              // 转录里还没有这次运行的终态行（工具前导、final 先于提交到达、历史读取失败）
              // 时，什么都不发布：正文与终态必须由 source-commit watcher 以 v3 源行投影，
              // 运行在此期间保持打开。但若本机根本没有 SQLite source-commit 源、且此前
              // 已向 Relay 转发过流式/工具 active 事件，则补发生命周期 `run.completed`
              // 关闭 active 状态，同时不生成空 assistant 气泡。
              const publishTerminalWithoutHistory = async (reason: string): Promise<void> => {
                if (providerRunId && canonicalRunId) {
                  if (
                    forwardedActiveLiveRuns.has(providerRunId)
                    && resolvedSessionKey
                    && !readOpenClawSourceCommitCursor({
                      sessionKey: resolvedSessionKey,
                      projectionGatewayId: opts.gatewayId,
                    }, sessionDefaults)
                  ) {
                    forgetForwardedActiveLiveRun(providerRunId);
                    await publishAndSendGatewayEvent(
                      event,
                      buildMobileAssistantCompletedPayload({
                        run: { runId: canonicalRunId, sessionKey: resolvedSessionKey },
                        includeTimelineEvents: true,
                      }),
                      false,
                      runContext?.promptText,
                    );
                    openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
                    return;
                  }
                  console.warn(`[relay] provider final for run ${canonicalRunId} deferred to source projection (${reason})`);
                  return;
                }
                await publishAndSendGatewayEvent(event, normalizedPayload, shouldPublishOffice, runContext?.promptText);
              };
              const fetchHistory = () =>
                requestChatHistoryFromClawConnect({ sessionKey: resolvedSessionKey, limit: 10 });
              const publishHistoryTerminal = () => withTimeout(
                fetchHistory(),
                CHAT_HISTORY_FETCH_TIMEOUT_MS,
                "chat.history",
              )
                .then(async (history) => {
                  // The terminal event is the only completion signal. Do not
                  // turn transcript visibility into a wall-clock race: a
                  // later provider terminal/history page will re-enter this
                  // path and reconcile the newly committed source rows.
                  const outcome = runContext ? extractHistoryOutcome(history, runContext, currentText) : null;
                  if (providerRunId && outcome) {
                  }
                  if (outcome?.kind === "final") {
                    const historyReplyMessageId = providerRunId
                      ? assistantHistoryReplyMessageId(outcome.message, canonicalRunId)
                      : undefined;
                    const basePayload = providerRunId
                      ? buildMobileAssistantFinalPayload({
                          run: { runId: canonicalRunId, sessionKey: resolvedSessionKey },
                          text: outcome.text,
                          ...chatLineage,
                          contentBlocks: runContext
                            ? hasCanonicalProjectionV3Snapshot(history)
                              ? mergeNonTextContentBlocks(
                                  nonTextContentBlocksFromHistory(outcome.message),
                                  extractExplicitParentMediaContent(history, outcome.message),
                                )
                              : extractHistoryMediaContent(history, runContext)
                            : nonTextContentBlocksFromHistory(outcome.message),
                          ...((replyMessageId ?? historyReplyMessageId)
                            ? { messageId: replyMessageId ?? historyReplyMessageId }
                            : {}),
                          includeTimelineEvents: true,
                          ...mobileAssistantUsageFromPayload(normalizedPayload),
                        })
                      : normalizedPayload;
                    const outgoingPayload = buildFinalPayloadFromHistoryOutcome(basePayload, outcome);
                    forgetForwardedActiveLiveRun(providerRunId);
                    await publishAndSendGatewayEvent(event, outgoingPayload, shouldPublishOffice, runContext?.promptText);
                    if (providerRunId) {
                      openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
                    }
                    return;
                  }
                  if (outcome?.kind === "error") {
                    const outgoingPayload = providerRunId
                      ? mergeCanonicalChatPayload(
                          normalizedPayload,
                          buildMobileAssistantErrorPayload({
                            run: { runId: canonicalRunId, sessionKey: resolvedSessionKey },
                            errorMessage: outcome.errorMessage,
                            includeTimelineEvents: true,
                          }),
                        )
                      : {
                          ...(normalizedPayload as Record<string, unknown>),
                          state: "error",
                          errorMessage: outcome.errorMessage,
                        };
                    forgetForwardedActiveLiveRun(providerRunId);
                    await publishAndSendGatewayEvent(event, outgoingPayload, shouldPublishOffice);
                    if (providerRunId) openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
                    return;
                  }
                  await publishTerminalWithoutHistory("transcript has no terminal row yet");
                })
                .catch((err) => {
                  console.error(`[relay] chat.history fetch failed: ${err}`);
                  void publishTerminalWithoutHistory("chat.history fetch failed");
                });
              runAfterAssistantSnapshot(runSnapshotKey, Boolean(replyMessageId), publishHistoryTerminal, Boolean(providerRunId));
              return;
            }

            if (providerRunId && (state === "error" || state === "failed" || state === "fail" || state === "aborted")) {
              forgetForwardedActiveLiveRun(providerRunId);
              chatRunContexts.delete(providerRunId);
              contextUsage.scheduleRefresh(p?.sessionKey, 450);
            }
            const isTerminal = state === "error" || state === "failed" || state === "fail" || state === "aborted";
            if (!isTerminal && providerRunId && canonicalRunId && resolvedSessionKey) {
              trackForwardedActiveLiveRun(providerRunId, canonicalRunId, resolvedSessionKey, runSnapshotKey);
            }
            runAfterAssistantSnapshot(runSnapshotKey, isTerminal, async () => {
              await publishAndSendGatewayEvent(event, realtimePayload, shouldPublishOffice);
              if (providerRunId && isTerminal) {
                forgetForwardedActiveLiveRun(providerRunId);
                openClawChatRunIdentities.clearTransient(opts.gatewayId, providerRunId);
              }
            }, Boolean(providerRunId && isTerminal));
            return;
          }
          if (event === "agent") {
            const p = normalizedPayload as { sessionKey?: string; runId?: string; stream?: string; data?: unknown };
            const providerRunId = typeof p?.runId === "string" ? p.runId.trim() : "";
            let runContext = providerRunId
              ? chatRunContexts.get(providerRunId) ?? openClawChatRunIdentities.resolve(opts.gatewayId, providerRunId)
              : undefined;
            const canonicalRunId = runContext?.canonicalRunId ?? providerRunId;
            const resolvedSessionKey = p?.sessionKey ?? runContext?.sessionKey;
            const mappedPayload = providerRunId && canonicalRunId && canonicalRunId !== providerRunId
              ? {
                  ...(normalizedPayload as Record<string, unknown>),
                  runId: canonicalRunId,
                  ...(resolvedSessionKey ? { sessionKey: resolvedSessionKey } : {}),
                }
              : normalizedPayload;
            const agentData = p?.data && typeof p.data === "object" && !Array.isArray(p.data)
              ? p.data as Record<string, unknown>
              : undefined;
            const agentPhase = typeof agentData?.phase === "string" ? agentData.phase.trim().toLowerCase() : "";
            const isTerminalAgentPhase =
              agentPhase === "result"
              || agentPhase === "end"
              || agentPhase === "completed"
              || agentPhase === "error"
              || agentPhase === "failed"
              || agentPhase === "denied"
              || agentPhase === "cancelled"
              || agentPhase === "canceled";
            if (
              providerRunId
              && resolvedSessionKey
              && (p?.stream === "tool" || p?.stream === "item")
              && !isTerminalAgentPhase
              && !openClawChatRunIdentities.isTerminal(opts.gatewayId, providerRunId)
            ) {
              trackForwardedActiveLiveRun(providerRunId, canonicalRunId, resolvedSessionKey, snapshotKeyForGatewayPayload(mappedPayload));
            }
            runAfterAssistantSnapshot(snapshotKeyForGatewayPayload(mappedPayload), false, () => (
              publishAndSendGatewayEvent(event, mappedPayload, shouldPublishOffice)
            ));
            return;
          }
          runAfterAssistantSnapshot(snapshotKeyForGatewayPayload(normalizedPayload), false, () => (
            publishAndSendGatewayEvent(event, normalizedPayload, shouldPublishOffice)
          ));
        },
      });

      gatewayClient.start();
    });

    relayWs.on("message", async (raw) => {
      let requestId: string | undefined;
      let methodForLog: string | undefined;
      let voiceInputRun: { runId: string; sessionKey: string } | undefined;
      try {
      const msg = parseRelayFrame<OpenClawRelayFromServer>(raw);
      if (!msg) {
        return;
      }

      if (msg.type === "heartbeat") {
        send({ type: "heartbeat" });
        return;
      }

      if (msg.type === "hello") {
        if (!isValidRelayHello(msg, opts.gatewayId)) {
          console.warn("[relay] invalid Relay hello; reconnecting without protocol downgrade");
          disconnectRelaySocketForRecovery(relayWs, "invalid_relay_hello");
          return;
        }
        if (relayHelloNegotiated) return;
        relayHelloNegotiated = true;
        if (relayHelloTimer) {
          clearTimeout(relayHelloTimer);
          relayHelloTimer = undefined;
        }
        const deliveryMode = reliableDeliveryModeFromRelayHello(msg);
        relayEventsAcknowledged = deliveryMode === "acknowledged";
        // 投递健康（积压清空或首个 ACK）才算连接就绪：握手成功但积压帧被反复背压断开时，
        // 不重置重连退避，避免 500ms 级闪断闪连。
        deliveryOutbox.attach(relayWs, deliveryMode, () => opts.onRelayReady?.());
        console.log(`[relay] reliable delivery mode=${deliveryMode}`);
        sourceCommitCheckpoints.markRelayHello(msg.protocolCapabilities);
        return;
      }

      if (msg.type === "event_ack") {
        if (!sourceCommitPublishFlow.acknowledge(msg.id)) deliveryOutbox.acknowledge(msg.id);
        return;
      }

      if (sourceCommitCheckpoints.handleResponse(msg)) {
        return;
      }

      if (msg.type === "response_ack") {
        deliveryOutbox.acknowledgeResponse(msg.id, msg.responsePhase);
        return;
      }

      if (msg.type !== "cmd" || !msg.method) return;

      requestId = msg.id;
      methodForLog = msg.method;

      // Handle clawpilot.provider.* commands locally (async)
      const providerPromise = handleProviderCommand(msg.method, msg.params);
      if (providerPromise !== null) {
        const result = await providerPromise;
        if (requestId) {
          send({
            type: "res",
            id: requestId,
            ok: result.ok,
            ...(result.ok
              ? { payload: result.payload }
              : { error: { message: result.error } }),
          });
        }
        return;
      }

      // 会话思考等级命令经网关 sessions.list / sessions.patch 读写，需要当前网关连接。
      const thinkingPromise = handleOpenClawThinkingCommand(msg.method, msg.params, gatewayClient);
      if (thinkingPromise !== null) {
        const result = await thinkingPromise;
        if (requestId) {
          send(result.ok
            ? { type: "res", id: requestId, ok: true, payload: result.payload }
            : { type: "res", id: requestId, ok: false, error: { message: result.error } });
        }
        return;
      }

      // Handle local commands without forwarding to the gateway.
      const localResult = await handleLocalCommand(msg.method, msg.params, {
        requestId,
        gatewayId: opts.gatewayId,
        publishEvent: (event) => send(event),
      });
      if (localResult !== null) {
        if (requestId) {
          if (localResult.ok) {
            send({ type: "res", id: requestId, ok: true, payload: localResult.payload });
          } else {
            send({ type: "res", id: requestId, ok: false, error: { message: localResult.error } });
          }
        }
        return;
      }

      if (msg.method === "chat.voice.send") {
        const voiceInput = await prepareOpenClawVoiceInputCommand(msg.params, {
          requestId,
          sessionDefaults,
        });
        voiceInputRun = voiceInput.run;
        msg.params = voiceInput.params;
        msg.method = voiceInput.method;
      }

      const commandMethod = msg.method;
      const rawCommandParams = msg.params;
      const rawParamsRecord = rawCommandParams && typeof rawCommandParams === "object" && !Array.isArray(rawCommandParams)
        ? (rawCommandParams as Record<string, unknown>)
        : undefined;
      const rawSessionKey = typeof rawParamsRecord?.sessionKey === "string" && rawParamsRecord.sessionKey.trim()
        ? rawParamsRecord.sessionKey.trim()
        : sessionDefaults.mainSessionKey;
      const normalizedSessionKey = canonicalizeSessionKey(rawSessionKey, sessionDefaults);
      const chatSendIdempotencyRequest = commandMethod === "chat.send" && rawParamsRecord
        ? buildChatSendIdempotencyRequest({
          gatewayId: opts.gatewayId,
          sessionKey: typeof normalizedSessionKey === "string" && normalizedSessionKey.trim()
            ? normalizedSessionKey.trim()
            : sessionDefaults.mainSessionKey,
          idempotencyKey: rawParamsRecord.idempotencyKey,
          payload: {
            method: "chat.send",
            params: {
              ...rawParamsRecord,
              sessionKey: normalizedSessionKey,
            },
          },
        })
        : undefined;

      const executeCommand = async (): Promise<OpenClawChatCommandExecution> => {
        const preparedParams = commandMethod === "chat.send"
          ? await prepareChatSendParams(rawCommandParams, {
            relayServerUrl: opts.relayServerUrl,
            relaySecret: opts.relaySecret,
          })
          : rawCommandParams;
        const providerIdentifiedParams = restoreOpenClawProviderRunIdForCommand(
          commandMethod,
          preparedParams,
          opts.gatewayId,
          openClawChatRunIdentities,
        );
        const params = canonicalizeRelayParams(commandMethod, providerIdentifiedParams, sessionDefaults);
        if (!gatewayClient && commandMethod !== "chat.history") {
          throw new Error("gateway not connected");
        }
        const paramsRecord = params && typeof params === "object" && !Array.isArray(params)
          ? params as Record<string, unknown>
          : undefined;
        if (commandMethod === "chat.send" || commandMethod === "agent") {
          const commandSessionKey = typeof paramsRecord?.sessionKey === "string" && paramsRecord.sessionKey.trim()
            ? paramsRecord.sessionKey.trim()
            : sessionDefaults.mainSessionKey;
          // OpenClaw 2026.8+ routes non-Control-UI live chat only to explicit
          // session subscribers. Subscribe before starting the run so its first
          // thinking/tool/text event cannot win the race with this request.
          await ensureSessionMessagesSubscribed(commandSessionKey);
        }
        const sourceRunIdForState = commandMethod === "chat.send"
          ? normalizeOpenClawMobileRunId(paramsRecord?.idempotencyKey)
            ?? normalizeOpenClawMobileRunId(voiceInputRun?.runId)
            ?? requestId
          : normalizeOpenClawMobileRunId(paramsRecord?.runId)
            ?? normalizeOpenClawMobileRunId(paramsRecord?.idempotencyKey)
            ?? requestId;
        if ((commandMethod === "chat.send" || commandMethod === "agent") && sourceRunIdForState) {
          await recordOpenClawActiveRun({
            gatewayId: opts.gatewayId,
            sessionKey: typeof paramsRecord?.sessionKey === "string" && paramsRecord.sessionKey.trim()
              ? paramsRecord.sessionKey.trim()
              : sessionDefaults.mainSessionKey,
            sourceRunId: sourceRunIdForState,
          });
        }
        const registerIdentity = (result: unknown): OpenClawChatRunIdentity | undefined => {
          const resultRecord = result && typeof result === "object" && !Array.isArray(result)
            ? result as Record<string, unknown>
            : undefined;
          const providerRunId =
            typeof resultRecord?.runId === "string" && resultRecord.runId.trim().length > 0
              ? resultRecord.runId.trim()
              : requestId;
          const canonicalRunId = commandMethod === "chat.send"
            ? normalizeOpenClawMobileRunId(paramsRecord?.idempotencyKey)
              ?? normalizeOpenClawMobileRunId(voiceInputRun?.runId)
              ?? providerRunId
            : providerRunId;
          if ((commandMethod !== "chat.send" && commandMethod !== "agent") || !providerRunId || !canonicalRunId) {
            return undefined;
          }
          const identity: OpenClawChatRunIdentity = {
            gatewayId: opts.gatewayId,
            providerRunId,
            canonicalRunId,
            sessionKey: typeof paramsRecord?.sessionKey === "string" && paramsRecord.sessionKey.trim().length > 0
              ? paramsRecord.sessionKey.trim()
              : sessionDefaults.mainSessionKey,
            promptText: typeof paramsRecord?.message === "string" && paramsRecord.message.trim().length > 0
              ? paramsRecord.message.trim()
              : undefined,
          };
          openClawChatRunIdentities.register(identity);
          setChatRunContext(identity.providerRunId, identity);
          void updateOpenClawActiveRunProviderId({
            gatewayId: opts.gatewayId,
            sessionKey: identity.sessionKey,
            sourceRunId: identity.canonicalRunId,
            providerRunId: identity.providerRunId,
          }).catch((error) => {
            console.warn(`[relay] failed to update OpenClaw active run provider id: ${String(error)}`);
          });
          return identity;
        };
        let identity: OpenClawChatRunIdentity | undefined;
        let result = commandMethod === "chat.history"
          ? await readRelayChatHistoryResponse(params)
          : await gatewayClient!.request(commandMethod, params, {
              // response 帧内同步登记，保证紧随其后的首个 delta 已能解析 canonical 身份。
              onResponse: (response) => {
                identity = registerIdentity(response);
              },
            });
        identity ??= registerIdentity(result);
        if (commandMethod === "agents.list" && gatewayClient) {
          result = await enrichAgentsListWithIdentities(result, gatewayClient);
        }
        return { params, result, identity };
      };
      const commandExecution = chatSendIdempotencyRequest
        ? openClawChatSendIdempotency.execute(chatSendIdempotencyRequest, executeCommand)
        : { status: "started" as const, promise: executeCommand() };

      commandExecution.promise
        .then(async ({ params, result, identity }) => {
          const paramsRecord =
            params && typeof params === "object" && !Array.isArray(params)
              ? (params as Record<string, unknown>)
              : undefined;
          const resultRecord = result && typeof result === "object" && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : undefined;
          const providerRunId =
            typeof resultRecord?.runId === "string" && resultRecord.runId.trim().length > 0
              ? resultRecord.runId.trim()
              : requestId;
          const canonicalRunId = commandMethod === "chat.send"
            ? normalizeOpenClawMobileRunId(paramsRecord?.idempotencyKey)
              ?? normalizeOpenClawMobileRunId(voiceInputRun?.runId)
              ?? providerRunId
            : providerRunId;
          if (commandExecution.status === "started") {
            const chatSendDedupeRequest = commandMethod === "chat.send"
              ? chatSendDedupe.buildRequest(paramsRecord)
              : undefined;
            if ((commandMethod === "chat.send" || commandMethod === "agent") && params && typeof params === "object" && !Array.isArray(params)) {
              const sessionKey =
                typeof paramsRecord?.sessionKey === "string" && paramsRecord.sessionKey.trim().length > 0
                  ? paramsRecord.sessionKey.trim()
                  : sessionDefaults.mainSessionKey;
              ensureSourceCommitWatcher(sessionKey);
              if (commandMethod === "chat.send" && chatSendDedupeRequest) {
                chatSendDedupe.register(chatSendDedupeRequest, providerRunId);
              }
              // Let a model switch settle before publishing context usage again.
              // Forced refreshes can replay a stale model snapshot and overwrite the new selection.
              contextUsage.scheduleRefresh(sessionKey, 1200);
            }
          }
          if (requestId) {
            const externallyIdentifiedResult = commandMethod === "chat.send" && canonicalRunId
              ? canonicalizeOpenClawChatSendResult(result, canonicalRunId)
              : result;
            // chat.history 已在 readRelayChatHistoryResponse 内完成媒体外链化与字节预算。
            send({ type: "res", id: requestId, ok: true, payload: externallyIdentifiedResult });
          }
        })
        .catch((err: unknown) => {
          console.error(`[relay] cmd failed method=${commandMethod} id=${requestId ?? "(no-id)"}: ${String(err)}`);
          if (requestId) {
            send({ type: "res", id: requestId, ok: false, error: { message: String(err) } });
          }
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[relay] cmd failed method=${methodForLog ?? "(unknown)"} id=${requestId ?? "(no-id)"}: ${message}`);
        const setupMessage = voiceInputSetupMessage(err, "openclaw");
        if (setupMessage && voiceInputRun) {
          send({
            type: "event",
            event: "chat",
            payload: buildMobileAssistantErrorPayload({
              run: voiceInputRun,
              errorMessage: setupMessage,
              includeTimelineEvents: true,
            }),
          });
          if (requestId) {
            send({ type: "res", id: requestId, ok: true, payload: voiceInputRun });
          }
        } else if (requestId) {
          send({ type: "res", id: requestId, ok: false, error: { message } });
        }
      }
    });

    relayWs.on("close", (code, reason) => {
      console.log(`Relay connection closed: ${code} ${reason.toString()}`);
      relayClosing = true;
      livenessMonitor?.stop();
      opts.onDisconnected?.(code);
      gatewayClient?.stop();
      gatewayClient = null;
      for (const watcher of sourceCommitWatchers.values()) watcher.close();
      sourceCommitWatchers.clear();
      sourceCommitCheckpoints.close(`relay closed ${code}`);
      sourceCommitPublishFlow.close(`relay closed ${code}`);
      chatSendDedupe.clearAll();
      contextUsage.dispose();
      if (relayHelloTimer) {
        clearTimeout(relayHelloTimer);
        relayHelloTimer = undefined;
      }
      assistantSnapshots.dispose();
      deliveryOutbox.detach(relayWs);
      resolve(shouldRetryRelayClose(code, opts.signal));
    });

    /** 去掉 provider payload 里的正文字段，只保留 run/session 等生命周期信息。 */
    function lifecycleOnlyChatPayload(payload: unknown): unknown {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
      const lifecycle = { ...(payload as Record<string, unknown>) };
      delete lifecycle.message;
      delete lifecycle.content;
      delete lifecycle.text;
      delete lifecycle.delta;
      return lifecycle;
    }

    function isOpenClawMediaDisplayPlaceholder(text?: string): boolean {
      const normalized = text?.replace(/\r/g, "").trim() ?? "";
      return /^(?:Media reply could not be displayed\.\s*)+$/i.test(normalized);
    }

    function hasCanonicalTerminalTimeline(payload: unknown): boolean {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
      const record = payload as Record<string, unknown>;
      const state = typeof record.state === "string" ? record.state.trim().toLowerCase() : "";
      if (!["final", "error", "failed", "fail", "aborted"].includes(state)) return false;
      return Array.isArray(record.timelineEvents) && record.timelineEvents.some((event) => {
        if (!event || typeof event !== "object" || Array.isArray(event)) return false;
        const eventType = (event as Record<string, unknown>).eventType;
        return typeof eventType === "string"
          && ["message.completed", "run.completed", "run.failed", "run.aborted"].includes(eventType);
      });
    }

    relayWs.on("error", (err) => {
      console.error("Relay WebSocket error:", err.message);
      // close event will follow
    });
  });
}
