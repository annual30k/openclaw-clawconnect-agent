import type { ClawConnectConfig } from "./config/config.js";
import type { GatewayType } from "./gateway-profiles.js";
export type GatewayRuntimeContext = {
    config: ClawConnectConfig;
    gatewayUrl: () => string;
    gatewayAuth: {
        token?: string;
        password?: string;
    };
    signal: AbortSignal;
    onConnected: () => void;
    /** Relay hello 校验通过、可靠投递 outbox 挂载且投递健康（积压清空或收到首个 ACK）后触发；仅此时才算一次成功连接并重置重连退避。 */
    onRelayReady: () => void;
    onDisconnected: (closeCode: number) => void;
};
export type GatewayRuntimeAdapter = {
    type: GatewayType;
    logsGatewayUrl: boolean;
    start: (context: GatewayRuntimeContext) => Promise<boolean>;
};
export declare function getGatewayRuntimeAdapter(gatewayType: GatewayType): GatewayRuntimeAdapter;
