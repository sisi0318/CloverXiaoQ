import type {
    CloverXiaoQConfig,
    DeepPartial,
    PluginStatus,
    XiaoQAuditLogEntry,
    XiaoQServerStatusResult,
    XiaoQSessionSummary,
    XiaoQTestChatResult,
} from "../shared";

import { bridge, log } from "clover:renderer";
import { BRIDGE_RPC, BRIDGE_STREAM, PLUGIN_NAME } from "../shared";

export const rendererLog = log(PLUGIN_NAME);

const pluginBridge = bridge.plugin(PLUGIN_NAME);

export const xiaoqApi = {
    getStatus(): Promise<PluginStatus> {
        return pluginBridge.call<PluginStatus>(BRIDGE_RPC.GET_STATUS);
    },

    getConfig(): Promise<CloverXiaoQConfig> {
        return pluginBridge.call<CloverXiaoQConfig>(BRIDGE_RPC.GET_CONFIG);
    },

    patchConfig(partial: DeepPartial<CloverXiaoQConfig>): Promise<CloverXiaoQConfig> {
        return pluginBridge.call<CloverXiaoQConfig>(BRIDGE_RPC.PATCH_CONFIG, partial);
    },

    resetConfig(): Promise<CloverXiaoQConfig> {
        return pluginBridge.call<CloverXiaoQConfig>(BRIDGE_RPC.RESET_CONFIG);
    },

    getServerStatus(): Promise<XiaoQServerStatusResult> {
        return pluginBridge.call<XiaoQServerStatusResult>(BRIDGE_RPC.GET_SERVER_STATUS);
    },

    regenerateKey(): Promise<XiaoQServerStatusResult> {
        return pluginBridge.call<XiaoQServerStatusResult>(BRIDGE_RPC.REGENERATE_KEY);
    },

    restartServer(): Promise<XiaoQServerStatusResult> {
        return pluginBridge.call<XiaoQServerStatusResult>(BRIDGE_RPC.RESTART_SERVER);
    },

    getAuditLogs(): Promise<XiaoQAuditLogEntry[]> {
        return pluginBridge.call<XiaoQAuditLogEntry[]>(BRIDGE_RPC.GET_AUDIT_LOGS);
    },

    clearAuditLogs(): Promise<XiaoQAuditLogEntry[]> {
        return pluginBridge.call<XiaoQAuditLogEntry[]>(BRIDGE_RPC.CLEAR_AUDIT_LOGS);
    },

    getSessions(): Promise<XiaoQSessionSummary[]> {
        return pluginBridge.call<XiaoQSessionSummary[]>(BRIDGE_RPC.GET_SESSIONS);
    },

    clearSessions(): Promise<XiaoQSessionSummary[]> {
        return pluginBridge.call<XiaoQSessionSummary[]>(BRIDGE_RPC.CLEAR_SESSIONS);
    },

    runTestChat(prompt?: string): Promise<XiaoQTestChatResult> {
        return pluginBridge.call<XiaoQTestChatResult>(BRIDGE_RPC.RUN_TEST_CHAT, prompt);
    },

    subscribeConfig(
        onChange: (cfg: CloverXiaoQConfig) => void,
    ): Promise<() => void> {
        return pluginBridge.subscribe<CloverXiaoQConfig>(
            BRIDGE_STREAM.CONFIG_CHANGED,
            batch => {
                const latest = batch[batch.length - 1];
                if (latest) {
                    onChange(latest);
                }
            },
        );
    },
};
