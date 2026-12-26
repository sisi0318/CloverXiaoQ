import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type {
    CloverXiaoQConfig,
    XiaoQAuditLogEntry,
    XiaoQServerStatusResult,
    XiaoQSessionSummary,
    XiaoQTestChatResult,
} from "../shared";
import type { OpenAIChatMessage } from "./markdown-cleaner";
import type { PluginEnv } from "./types";

import * as crypto from "node:crypto";
import * as http from "node:http";
import {
    BRIDGE_RPC,
    PLUGIN_NAME,
    PLUGIN_VERSION,
    XIAOQ_MODELS,
} from "../shared";
import { extractOpenAIMessageText } from "./markdown-cleaner";
import { XiaoQClient } from "./xiaoq-client";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_AUDIT_LOGS = 50;
const SSE_KEEPALIVE_MS = 15_000;
const MODEL_CREATED_TS = 1767225600; // 2026-01-01T00:00:00Z

const BUILTIN_MODELS = [
    {
        id: XIAOQ_MODELS.STATELESS,
        object: "model",
        created: MODEL_CREATED_TS,
        owned_by: "tencent-qq-xiaoq",
        description: "QQ 小Q（单次无状态对话，每次开启独立临时会话并自动清理）",
    },
    {
        id: XIAOQ_MODELS.SESSION,
        object: "model",
        created: MODEL_CREATED_TS,
        owned_by: "tencent-qq-xiaoq",
        description: "QQ 小Q（原生多轮会话，按 X-Session-Id 或 user 字段复用上下文）",
    },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function generateApiKey(): string {
    return `sk-xiaoq-${crypto.randomBytes(20).toString("hex")}`;
}

function timingSafeEqualStr(a: string, b: string): boolean {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) {
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) {
        return true;
    }
    try {
        const u = new URL(originHeader);
        const host = u.hostname.toLowerCase();
        return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    }
    catch {
        return false;
    }
}

function parseStopSequences(raw: unknown): string[] {
    if (typeof raw === "string") {
        return raw.length > 0 ? [raw] : [];
    }
    if (Array.isArray(raw)) {
        return raw.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 8);
    }
    return [];
}

function makePromptPreview(messages: OpenAIChatMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (String(messages[i].role || "").toLowerCase() === "user") {
            const text = extractOpenAIMessageText(messages[i].content).replace(/\s+/g, " ").trim();
            if (text) {
                return text.length > 64 ? `${text.slice(0, 64)}…` : text;
            }
        }
    }
    const first = messages[0] ? extractOpenAIMessageText(messages[0].content).replace(/\s+/g, " ").trim() : "";
    return first.length > 64 ? `${first.slice(0, 64)}…` : (first || "(empty)");
}

export class XiaoQOpenAIServer {
    private env!: PluginEnv;
    private client!: XiaoQClient;
    private server: Server | null = null;
    private runningPort = 0;
    private lastError = "";
    private totalRequests = 0;
    private readonly auditLogs: XiaoQAuditLogEntry[] = [];

    init(env: PluginEnv): void {
        this.env = env;
        this.client = new XiaoQClient(env);
        this.client.init();

        // 首次加载自动生成随机 API Key
        const cfg = env.config.get();
        if (!cfg.server.apiKey) {
            env.config.patch({ server: { apiKey: generateApiKey() } });
        }

        this.registerBridgeRpc();

        if (env.config.get().server.enabled) {
            void this.start();
        }
    }

    onConfigChange(next: CloverXiaoQConfig, prev: CloverXiaoQConfig): void {
        const enabledChanged = next.server.enabled !== prev.server.enabled;
        const portChanged = next.server.port !== prev.server.port;

        if (!next.server.apiKey) {
            this.env.config.patch({ server: { apiKey: generateApiKey() } });
            return;
        }

        if (!next.server.enabled) {
            if (this.server) {
                void this.stop();
            }
            return;
        }

        if (enabledChanged || portChanged || !this.server) {
            void this.restart();
        }
    }

    dispose(): void {
        this.client?.dispose();
        void this.stop();
    }

    private registerBridgeRpc(): void {
        const { bridge } = this.env.ctx;

        bridge.handle(
            BRIDGE_RPC.GET_SERVER_STATUS,
            (): XiaoQServerStatusResult => this.getStatus(),
            { exposure: "renderer" },
        );

        bridge.handle(
            BRIDGE_RPC.REGENERATE_KEY,
            (): XiaoQServerStatusResult => {
                const newKey = generateApiKey();
                this.env.config.patch({ server: { apiKey: newKey } });
                return this.getStatus();
            },
            { exposure: "renderer" },
        );

        bridge.handle(
            BRIDGE_RPC.RESTART_SERVER,
            async (): Promise<XiaoQServerStatusResult> => {
                await this.restart();
                return this.getStatus();
            },
            { exposure: "renderer" },
        );

        bridge.handle(
            BRIDGE_RPC.GET_AUDIT_LOGS,
            (): XiaoQAuditLogEntry[] => [...this.auditLogs],
            { exposure: "renderer" },
        );

        bridge.handle(
            BRIDGE_RPC.CLEAR_AUDIT_LOGS,
            (): XiaoQAuditLogEntry[] => {
                this.auditLogs.length = 0;
                return [];
            },
            { exposure: "renderer" },
        );

        bridge.handle(
            BRIDGE_RPC.GET_SESSIONS,
            (): XiaoQSessionSummary[] => this.client.listSessions(),
            { exposure: "renderer" },
        );

        bridge.handle(
            BRIDGE_RPC.CLEAR_SESSIONS,
            async (): Promise<XiaoQSessionSummary[]> => {
                await this.client.clearAllSessions();
                return [];
            },
            { exposure: "renderer" },
        );

        bridge.handle(
            BRIDGE_RPC.RUN_TEST_CHAT,
            async (customPrompt?: string): Promise<XiaoQTestChatResult> => {
                const prompt = typeof customPrompt === "string" && customPrompt.trim()
                    ? customPrompt.trim()
                    : "你好，请用简短的一句话确认你已在线。";
                const startedAt = Date.now();
                try {
                    const result = await this.client.chat({
                        messages: [{ role: "user", content: prompt }],
                        useSession: false,
                        timeoutMs: 30_000,
                    });
                    this.recordAudit({
                        model: `${XIAOQ_MODELS.STATELESS} (测试)`,
                        stream: false,
                        promptPreview: prompt,
                        outputChars: result.content.length,
                        ok: true,
                        durationMs: result.durationMs,
                    });
                    return {
                        ok: true,
                        reply: result.content,
                        reasoning: result.reasoningContent || undefined,
                        durationMs: result.durationMs,
                    };
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    const durationMs = Date.now() - startedAt;
                    this.recordAudit({
                        model: `${XIAOQ_MODELS.STATELESS} (测试)`,
                        stream: false,
                        promptPreview: prompt,
                        outputChars: 0,
                        ok: false,
                        error: msg,
                        durationMs,
                    });
                    return {
                        ok: false,
                        durationMs,
                        error: msg,
                    };
                }
            },
            { exposure: "renderer" },
        );
    }

    getStatus(): XiaoQServerStatusResult {
        const cfg = this.env.config.get();
        const port = this.runningPort || cfg.server.port;
        const base = `http://127.0.0.1:${port}`;
        return {
            enabled: cfg.server.enabled,
            running: Boolean(this.server?.listening),
            port,
            baseUrl: `${base}/v1`,
            chatCompletionsUrl: `${base}/v1/chat/completions`,
            modelsUrl: `${base}/v1/models`,
            healthUrl: `${base}/health`,
            requireAuth: cfg.server.requireAuth,
            apiKey: cfg.server.apiKey,
            activeRequests: this.client?.getActiveRequestCount() ?? 0,
            activeSessions: this.client?.getActiveSessionCount() ?? 0,
            totalRequests: this.totalRequests,
            error: this.lastError || undefined,
        };
    }

    private recordAudit(entry: Omit<XiaoQAuditLogEntry, "id" | "timestamp">): void {
        this.auditLogs.unshift({
            id: crypto.randomBytes(6).toString("hex"),
            timestamp: new Date().toISOString(),
            ...entry,
        });
        if (this.auditLogs.length > MAX_AUDIT_LOGS) {
            this.auditLogs.length = MAX_AUDIT_LOGS;
        }
    }

    async start(): Promise<void> {
        const cfg = this.env.config.get();
        if (!cfg.server.enabled) {
            return;
        }
        if (this.server?.listening) {
            return;
        }
        this.lastError = "";

        const srv = http.createServer((req, res) => {
            void this.handleHttpRequest(req, res).catch(err => {
                this.env.ctx.logger.error(`OpenAI HTTP unhandled error: ${String(err)}`);
                if (!res.headersSent) {
                    this.sendOpenAIError(res, 500, "内部服务错误", "server_error");
                }
                else if (!res.writableEnded) {
                    res.end();
                }
            });
        });

        await new Promise<void>(resolve => {
            const onError = (err: NodeJS.ErrnoException) => {
                this.lastError = err.code === "EADDRINUSE"
                    ? `端口 ${cfg.server.port} 已被其他程序占用，请更换监听端口`
                    : `启动失败: ${err.message}`;
                this.env.ctx.logger.error(`CloverXiaoQ HTTP listen error: ${this.lastError}`);
                this.server = null;
                this.runningPort = 0;
                resolve();
            };

            srv.once("error", onError);
            srv.listen(cfg.server.port, "127.0.0.1", () => {
                srv.off("error", onError);
                this.server = srv;
                this.runningPort = cfg.server.port;
                this.lastError = "";
                this.env.ctx.logger.info(
                    `CloverXiaoQ OpenAI API listening on http://127.0.0.1:${cfg.server.port}/v1`,
                );
                resolve();
            });
        });
    }

    async stop(): Promise<void> {
        const srv = this.server;
        this.server = null;
        this.runningPort = 0;
        if (!srv) {
            return;
        }
        await new Promise<void>(resolve => {
            srv.closeAllConnections?.();
            srv.close(() => resolve());
        });
    }

    async restart(): Promise<void> {
        await this.stop();
        if (this.env.config.get().server.enabled) {
            await this.start();
        }
    }

    private setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
        const origin = req.headers.origin;
        if (origin && isAllowedOrigin(origin)) {
            res.setHeader("Access-Control-Allow-Origin", origin);
            res.setHeader("Vary", "Origin");
            res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
            res.setHeader(
                "Access-Control-Allow-Headers",
                "Content-Type, Authorization, X-Api-Key, X-Session-Id",
            );
        }
    }

    private sendJson(res: ServerResponse, status: number, payload: unknown): void {
        const body = JSON.stringify(payload);
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Content-Length", Buffer.byteLength(body));
        res.end(body);
    }

    private sendOpenAIError(
        res: ServerResponse,
        status: number,
        message: string,
        type: string,
        code: string | null = null,
    ): void {
        this.sendJson(res, status, {
            error: {
                message,
                type,
                param: null,
                code,
            },
        });
    }

    private verifyAuth(req: IncomingMessage): boolean {
        const cfg = this.env.config.get().server;
        if (!cfg.requireAuth) {
            return true;
        }
        const expected = cfg.apiKey;
        if (!expected) {
            return false;
        }

        const authHeader = req.headers.authorization;
        if (typeof authHeader === "string") {
            const match = authHeader.match(/^Bearer\s+(.+)$/i);
            if (match && timingSafeEqualStr(match[1].trim(), expected)) {
                return true;
            }
        }
        const xApiKey = req.headers["x-api-key"];
        if (typeof xApiKey === "string" && timingSafeEqualStr(xApiKey.trim(), expected)) {
            return true;
        }
        return false;
    }

    private readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            let total = 0;
            let tooLarge = false;

            req.on("data", (chunk: Buffer | string) => {
                if (tooLarge) {
                    return;
                }
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.length;
                if (total > MAX_BODY_BYTES) {
                    tooLarge = true;
                    const err = new Error("请求体过大（上限 4 MB）") as Error & { statusCode?: number };
                    err.statusCode = 413;
                    reject(err);
                    return;
                }
                chunks.push(buf);
            });

            req.on("end", () => {
                if (tooLarge) {
                    return;
                }
                const raw = Buffer.concat(chunks).toString("utf8").trim();
                if (!raw) {
                    resolve({});
                    return;
                }
                try {
                    const parsed = JSON.parse(raw);
                    if (!isRecord(parsed)) {
                        const err = new Error("请求体必须为 JSON 对象") as Error & { statusCode?: number };
                        err.statusCode = 400;
                        reject(err);
                        return;
                    }
                    resolve(parsed);
                }
                catch {
                    const err = new Error("无效的 JSON 请求体") as Error & { statusCode?: number };
                    err.statusCode = 400;
                    reject(err);
                }
            });

            req.on("error", err => reject(err));
        });
    }

    private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        // 防护 DNS Rebinding / 跨站浏览器访问本地端口
        if (!isAllowedOrigin(req.headers.origin)) {
            this.sendOpenAIError(
                res,
                403,
                "Forbidden: non-localhost Origin is not allowed",
                "permission_error",
                "origin_not_allowed",
            );
            return;
        }
        this.setCorsHeaders(req, res);

        if (req.method === "OPTIONS") {
            res.statusCode = 204;
            res.end();
            return;
        }

        const url = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = url.pathname.replace(/\/+$/, "") || "/";

        // 1) 健康检查（免鉴权）
        if (req.method === "GET" && (pathname === "/health" || pathname === "/v1/health")) {
            this.sendJson(res, 200, {
                ok: true,
                plugin: PLUGIN_NAME,
                version: PLUGIN_VERSION,
                qqReady: this.env.ctx.nt.isReady(),
                running: Boolean(this.server?.listening),
                activeRequests: this.client.getActiveRequestCount(),
                activeSessions: this.client.getActiveSessionCount(),
            });
            return;
        }

        // 以下接口全部校验 Bearer API Key
        if (!this.verifyAuth(req)) {
            res.setHeader("WWW-Authenticate", 'Bearer realm="CloverXiaoQ"');
            this.sendOpenAIError(
                res,
                401,
                "Invalid or missing API key. Provide Authorization: Bearer <api_key>.",
                "invalid_request_error",
                "invalid_api_key",
            );
            return;
        }

        // 2) GET /v1/models
        if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
            this.sendJson(res, 200, {
                object: "list",
                data: BUILTIN_MODELS.map(m => ({
                    id: m.id,
                    object: m.object,
                    created: m.created,
                    owned_by: m.owned_by,
                })),
            });
            return;
        }

        // 3) GET /v1/models/:id
        const modelMatch = pathname.match(/^\/(?:v1\/)?models\/([^/]+)$/);
        if (req.method === "GET" && modelMatch) {
            const id = decodeURIComponent(modelMatch[1]);
            const found = BUILTIN_MODELS.find(m => m.id === id);
            if (!found) {
                this.sendOpenAIError(res, 404, `Model '${id}' does not exist`, "invalid_request_error", "model_not_found");
                return;
            }
            this.sendJson(res, 200, {
                id: found.id,
                object: found.object,
                created: found.created,
                owned_by: found.owned_by,
            });
            return;
        }

        // 4) 会话管理端点：GET /v1/sessions & DELETE /v1/sessions/:key
        if (req.method === "GET" && pathname === "/v1/sessions") {
            this.sendJson(res, 200, {
                object: "list",
                data: this.client.listSessions(),
            });
            return;
        }

        const sessionDelMatch = pathname.match(/^\/v1\/sessions\/([^/]+)$/);
        if (req.method === "DELETE" && sessionDelMatch) {
            const key = decodeURIComponent(sessionDelMatch[1]);
            const deleted = await this.client.deleteSession(key);
            this.sendJson(res, deleted ? 200 : 404, {
                deleted,
                key,
            });
            return;
        }

        // 5) 核心端点：POST /v1/chat/completions
        if (req.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/chat/completions")) {
            await this.handleChatCompletions(req, res);
            return;
        }

        this.sendOpenAIError(res, 404, `Unknown endpoint: ${req.method} ${pathname}`, "invalid_request_error", "not_found");
    }

    private async handleChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
        let body: Record<string, unknown>;
        try {
            body = await this.readJsonBody(req);
        }
        catch (err) {
            const status = (err as { statusCode?: number }).statusCode ?? 400;
            this.sendOpenAIError(res, status, err instanceof Error ? err.message : String(err), "invalid_request_error");
            return;
        }

        const cfg = this.env.config.get();
        const rawModel = typeof body.model === "string" && body.model.trim()
            ? body.model.trim()
            : XIAOQ_MODELS.STATELESS;

        const isKnownModel = rawModel === XIAOQ_MODELS.STATELESS || rawModel === XIAOQ_MODELS.SESSION;
        if (!isKnownModel && !cfg.behavior.allowAnyModelName) {
            this.sendOpenAIError(
                res,
                404,
                `Unsupported model '${rawModel}'. Available models: ${XIAOQ_MODELS.STATELESS}, ${XIAOQ_MODELS.SESSION}`,
                "invalid_request_error",
                "model_not_found",
            );
            return;
        }

        const useSession = rawModel === XIAOQ_MODELS.SESSION;
        const responseModel = isKnownModel ? rawModel : rawModel;

        if (!Array.isArray(body.messages) || body.messages.length === 0) {
            this.sendOpenAIError(
                res,
                400,
                "`messages` must be a non-empty array",
                "invalid_request_error",
                "invalid_messages",
            );
            return;
        }

        const messages: OpenAIChatMessage[] = [];
        for (const item of body.messages) {
            if (!isRecord(item) || typeof item.role !== "string") {
                this.sendOpenAIError(
                    res,
                    400,
                    "Each item in `messages` must be an object with a `role` string",
                    "invalid_request_error",
                );
                return;
            }
            messages.push({
                role: item.role,
                content: item.content as OpenAIChatMessage["content"],
                name: typeof item.name === "string" ? item.name : undefined,
            });
        }

        const stream = Boolean(body.stream);
        const includeUsage = isRecord(body.stream_options) && Boolean(body.stream_options.include_usage);
        const stopSequences = parseStopSequences(body.stop);
        const headerSessionId = typeof req.headers["x-session-id"] === "string"
            ? req.headers["x-session-id"].trim()
            : "";
        const bodyUser = typeof body.user === "string" ? body.user.trim() : "";
        const sessionKey = headerSessionId || bodyUser || "default";

        const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
        const created = Math.floor(Date.now() / 1000);
        const promptPreview = makePromptPreview(messages);
        const startedAt = Date.now();
        this.totalRequests++;

        const abortController = new AbortController();
        let responseFinished = false;
        const onClientClose = () => {
            if (!responseFinished && !abortController.signal.aborted) {
                abortController.abort();
            }
        };
        res.on("close", onClientClose);

        if (!stream) {
            try {
                const result = await this.client.chat({
                    messages,
                    useSession,
                    sessionKey,
                    stopSequences,
                    signal: abortController.signal,
                });
                responseFinished = true;
                this.recordAudit({
                    model: responseModel,
                    stream: false,
                    promptPreview,
                    outputChars: result.content.length,
                    ok: true,
                    durationMs: result.durationMs,
                });

                const messageObj: Record<string, unknown> = {
                    role: "assistant",
                    content: result.content,
                };
                if (result.reasoningContent) {
                    messageObj.reasoning_content = result.reasoningContent;
                }

                this.sendJson(res, 200, {
                    id: completionId,
                    object: "chat.completion",
                    created,
                    model: responseModel,
                    choices: [
                        {
                            index: 0,
                            message: messageObj,
                            logprobs: null,
                            finish_reason: result.finishReason,
                        },
                    ],
                    usage: {
                        prompt_tokens: result.promptTokens,
                        completion_tokens: result.completionTokens,
                        total_tokens: result.totalTokens,
                    },
                });
            }
            catch (err) {
                responseFinished = true;
                const status = (err as { statusCode?: number }).statusCode ?? 500;
                const msg = err instanceof Error ? err.message : String(err);
                this.recordAudit({
                    model: responseModel,
                    stream: false,
                    promptPreview,
                    outputChars: 0,
                    ok: false,
                    error: msg,
                    durationMs: Date.now() - startedAt,
                });
                if (!res.headersSent && !res.writableEnded) {
                    this.sendOpenAIError(
                        res,
                        status,
                        msg,
                        status === 429 ? "rate_limit_error" : (status >= 500 ? "server_error" : "invalid_request_error"),
                    );
                }
            }
            finally {
                res.off("close", onClientClose);
            }
            return;
        }

        // SSE 流式响应
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        const writeSseChunk = (payload: Record<string, unknown>) => {
            if (!res.writableEnded && !res.destroyed) {
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
            }
        };

        // 首帧声明 assistant 角色
        writeSseChunk({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: responseModel,
            choices: [
                {
                    index: 0,
                    delta: { role: "assistant", content: "" },
                    logprobs: null,
                    finish_reason: null,
                },
            ],
        });

        // 小Q 检索网页可能需要 4-8 秒首字延迟，定期发 SSE 注释保活
        const keepalive = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
                res.write(": keepalive\n\n");
            }
        }, SSE_KEEPALIVE_MS);

        try {
            const result = await this.client.chat({
                messages,
                useSession,
                sessionKey,
                stopSequences,
                signal: abortController.signal,
                onDelta: delta => {
                    const deltaObj: Record<string, string> = {};
                    if (delta.reasoningContent) {
                        deltaObj.reasoning_content = delta.reasoningContent;
                    }
                    if (delta.content) {
                        deltaObj.content = delta.content;
                    }
                    if (Object.keys(deltaObj).length === 0) {
                        return;
                    }
                    writeSseChunk({
                        id: completionId,
                        object: "chat.completion.chunk",
                        created,
                        model: responseModel,
                        choices: [
                            {
                                index: 0,
                                delta: deltaObj,
                                logprobs: null,
                                finish_reason: null,
                            },
                        ],
                    });
                },
            });

            responseFinished = true;
            this.recordAudit({
                model: responseModel,
                stream: true,
                promptPreview,
                outputChars: result.content.length,
                ok: true,
                durationMs: result.durationMs,
            });

            writeSseChunk({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: responseModel,
                choices: [
                    {
                        index: 0,
                        delta: {},
                        logprobs: null,
                        finish_reason: result.finishReason,
                    },
                ],
            });

            if (includeUsage) {
                writeSseChunk({
                    id: completionId,
                    object: "chat.completion.chunk",
                    created,
                    model: responseModel,
                    choices: [],
                    usage: {
                        prompt_tokens: result.promptTokens,
                        completion_tokens: result.completionTokens,
                        total_tokens: result.totalTokens,
                    },
                });
            }

            if (!res.writableEnded && !res.destroyed) {
                res.write("data: [DONE]\n\n");
                res.end();
            }
        }
        catch (err) {
            responseFinished = true;
            const msg = err instanceof Error ? err.message : String(err);
            const aborted = abortController.signal.aborted;
            this.recordAudit({
                model: responseModel,
                stream: true,
                promptPreview,
                outputChars: 0,
                ok: false,
                error: aborted ? "客户端主动断开" : msg,
                durationMs: Date.now() - startedAt,
            });
            if (!res.writableEnded && !res.destroyed) {
                writeSseChunk({
                    error: {
                        message: msg,
                        type: "server_error",
                        param: null,
                        code: null,
                    },
                });
                res.write("data: [DONE]\n\n");
                res.end();
            }
        }
        finally {
            clearInterval(keepalive);
            res.off("close", onClientClose);
        }
    }
}
