export type CitationMode = "markdown" | "strip";

export interface XiaoQServerConfig {
    /** 是否启用本地 OpenAI 兼容 HTTP 服务（仅监听 127.0.0.1） */
    enabled: boolean;
    /** 本机监听端口（默认 31895） */
    port: number;
    /** 是否要求携带 Bearer API Key 认证（推荐开启） */
    requireAuth: boolean;
    /** 自动生成或自定义的 API Key */
    apiKey: string;
}

export interface XiaoQBehaviorConfig {
    /** 未知 model 名称是否自动回落到 xiaoq（便于第三方客户端即插即用） */
    allowAnyModelName: boolean;
    /** 网页搜索引用标签处理方式：markdown 转为内联链接，strip 移除引用标签 */
    citationMode: CitationMode;
    /** 是否透传思考过程（reasoning_content 字段） */
    includeReasoning: boolean;
    /** 单次请求最大超时时间（秒） */
    timeoutSeconds: number;
    /** 最大并发请求数 */
    maxConcurrent: number;
    /** 闲聊多气泡模式下气泡间静默等待时间（毫秒） */
    chitChatQuietMs: number;
    /** xiaoq-session 模式空闲会话保留时长（分钟） */
    sessionTtlMinutes: number;
    /** 临时会话结束后是否自动从服务端清理，避免污染 QQ 小Q 记录 */
    autoCleanupTempSession: boolean;
}

export interface CloverXiaoQConfig {
    server: XiaoQServerConfig;
    behavior: XiaoQBehaviorConfig;
}

export type DeepPartial<T> = {
    [K in keyof T]?: T[K] extends Array<infer U>
        ? U[]
        : T[K] extends object
            ? DeepPartial<T[K]>
            : T[K];
};

export const DEFAULT_CONFIG: CloverXiaoQConfig = {
    server: {
        enabled: true,
        port: 31895,
        requireAuth: true,
        apiKey: "",
    },
    behavior: {
        allowAnyModelName: true,
        citationMode: "markdown",
        includeReasoning: true,
        timeoutSeconds: 120,
        maxConcurrent: 3,
        chitChatQuietMs: 2500,
        sessionTtlMinutes: 30,
        autoCleanupTempSession: true,
    },
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBool(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

function asClampedInt(
    value: unknown,
    fallback: number,
    min: number,
    max: number,
): number {
    if (
        value === null
        || value === undefined
        || typeof value === "boolean"
        || (typeof value === "string" && value.trim() === "")
    ) {
        return fallback;
    }
    const n = Number(value);
    if (!Number.isFinite(n)) {
        return fallback;
    }
    return Math.max(min, Math.min(max, Math.trunc(n)));
}

function asCitationMode(value: unknown, fallback: CitationMode): CitationMode {
    if (value === "markdown" || value === "strip") {
        return value;
    }
    return fallback;
}

export function normalizeConfig(
    input: unknown,
    base: CloverXiaoQConfig = DEFAULT_CONFIG,
): CloverXiaoQConfig {
    const root = isRecord(input) ? input : {};
    const server = isRecord(root.server) ? root.server : {};
    const behavior = isRecord(root.behavior) ? root.behavior : {};

    return {
        server: {
            enabled: asBool(server.enabled, base.server.enabled),
            port: asClampedInt(server.port, base.server.port, 1024, 65535),
            requireAuth: asBool(server.requireAuth, base.server.requireAuth),
            apiKey: typeof server.apiKey === "string"
                ? server.apiKey.trim()
                : base.server.apiKey,
        },
        behavior: {
            allowAnyModelName: asBool(behavior.allowAnyModelName, base.behavior.allowAnyModelName),
            citationMode: asCitationMode(behavior.citationMode, base.behavior.citationMode),
            includeReasoning: asBool(behavior.includeReasoning, base.behavior.includeReasoning),
            timeoutSeconds: asClampedInt(behavior.timeoutSeconds, base.behavior.timeoutSeconds, 15, 600),
            maxConcurrent: asClampedInt(behavior.maxConcurrent, base.behavior.maxConcurrent, 1, 8),
            chitChatQuietMs: asClampedInt(behavior.chitChatQuietMs, base.behavior.chitChatQuietMs, 800, 10000),
            sessionTtlMinutes: asClampedInt(behavior.sessionTtlMinutes, base.behavior.sessionTtlMinutes, 5, 180),
            autoCleanupTempSession: asBool(behavior.autoCleanupTempSession, base.behavior.autoCleanupTempSession),
        },
    };
}
