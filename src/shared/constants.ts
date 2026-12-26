export const PLUGIN_NAME = "CloverXiaoQ";
export const PLUGIN_VERSION = "0.1.0";

export const XIAOQ_MODELS = {
    STATELESS: "xiaoq",
    SESSION: "xiaoq-session",
} as const;

export const BRIDGE_RPC = {
    GET_STATUS: "getStatus",
    GET_CONFIG: "getConfig",
    PATCH_CONFIG: "patchConfig",
    RESET_CONFIG: "resetConfig",
    GET_SERVER_STATUS: "getServerStatus",
    REGENERATE_KEY: "regenerateKey",
    RESTART_SERVER: "restartServer",
    GET_AUDIT_LOGS: "getAuditLogs",
    CLEAR_AUDIT_LOGS: "clearAuditLogs",
    GET_SESSIONS: "getSessions",
    CLEAR_SESSIONS: "clearSessions",
    RUN_TEST_CHAT: "runTestChat",
} as const;

export const BRIDGE_STREAM = {
    CONFIG_CHANGED: "config-changed",
} as const;

export interface PluginStatus {
    name: string;
    pluginVersion: string;
    coreVersion: string;
    qqVersion: string;
    mode: string;
    qqReady: boolean;
    selfUin: string;
    selfUid: string;
    selfNickname: string;
}

export interface XiaoQServerStatusResult {
    enabled: boolean;
    running: boolean;
    port: number;
    baseUrl: string;
    chatCompletionsUrl: string;
    modelsUrl: string;
    healthUrl: string;
    requireAuth: boolean;
    apiKey: string;
    activeRequests: number;
    activeSessions: number;
    totalRequests: number;
    error?: string;
}

export interface XiaoQSessionSummary {
    key: string;
    chatId: string;
    turns: number;
    createdAt: string;
    lastUsedAt: string;
}

export interface XiaoQAuditLogEntry {
    id: string;
    timestamp: string;
    model: string;
    stream: boolean;
    promptPreview: string;
    outputChars: number;
    ok: boolean;
    error?: string;
    durationMs: number;
}

export interface XiaoQTestChatResult {
    ok: boolean;
    reply?: string;
    reasoning?: string;
    durationMs: number;
    error?: string;
}

export function normalizeNumericId(raw: unknown): string {
    if (typeof raw === "bigint") {
        return raw > 0n ? raw.toString() : "";
    }
    if (typeof raw === "number") {
        return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : "";
    }
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        return /^\d+$/.test(trimmed) && trimmed !== "0" ? trimmed : "";
    }
    return "";
}

export function normalizeUid(raw: unknown): string {
    if (typeof raw !== "string") {
        return "";
    }
    const trimmed = raw.trim();
    return trimmed.startsWith("u_") && trimmed.length > 2 ? trimmed : "";
}
