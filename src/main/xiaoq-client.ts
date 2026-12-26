import type { CitationMode, XiaoQSessionSummary } from "../shared";
import type { OpenAIChatMessage } from "./markdown-cleaner";
import type { PluginEnv } from "./types";

import {
    buildSessionTurnPrompt,
    buildStatelessPrompt,
    cleanXiaoQMarkdownChunk,
    estimateTokens,
} from "./markdown-cleaner";

export const CHAT_TYPE_AI_ASSISTANT = 45;
const KERNEL_CALL_TIMEOUT_MS = 20_000;
const SESSION_SWEEP_INTERVAL_MS = 60_000;
const FALLBACK_POLL_IDLE_MS = 6_000;
const FALLBACK_POLL_INTERVAL_MS = 2_500;
const NON_AGENT_END_DEBOUNCE_MS = 180;

export interface XiaoQPeer {
    chatType: number;
    peerUid: string;
    guildId: string;
}

export interface XiaoQStreamDelta {
    content?: string;
    reasoningContent?: string;
}

export interface XiaoQChatRequest {
    messages: OpenAIChatMessage[];
    /** true 使用 xiaoq-session 复用会话；false 每次创建隔离临时会话并用完即清 */
    useSession: boolean;
    /** useSession=true 时的会话隔离键 */
    sessionKey?: string;
    /** 覆盖引用渲染模式 */
    citationMode?: CitationMode;
    /** 是否输出 reasoning_content */
    includeReasoning?: boolean;
    /** OpenAI stop 停止序列 */
    stopSequences?: string[];
    /** 单次超时（毫秒） */
    timeoutMs?: number;
    /** 客户端断连取消信号 */
    signal?: AbortSignal;
    /** 流式增量回调 */
    onDelta?: (delta: XiaoQStreamDelta) => void;
}

export interface XiaoQChatResult {
    content: string;
    reasoningContent: string;
    finishReason: "stop" | "length";
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    chatId: string;
    durationMs: number;
}

interface SessionEntry {
    key: string;
    chatId: string;
    peer: XiaoQPeer;
    turns: number;
    createdAt: number;
    lastUsedAt: number;
    knownMsgIds: Set<string>;
    tailQueue: Promise<void>;
}

interface BubbleState {
    msgId: string;
    emittedReasoning: string;
    emittedContent: string;
    hasAgentEnd: boolean;
    isChitChat: boolean | null;
    isChitChatEnd: boolean;
    pushStatus: number;
}

interface ActiveTurn {
    chatId: string;
    peer: XiaoQPeer;
    userMsgId: string;
    userMsgSeq: number;
    knownMsgIds: Set<string>;
    citationMode: CitationMode;
    includeReasoning: boolean;
    chitChatQuietMs: number;
    stopSequences: string[];
    maxStopLen: number;
    bubbles: Map<string, BubbleState>;
    latestAiMsgId: string;
    hasEmittedAnyContent: boolean;
    lastBubbleIdWithContent: string;
    /** 待匹配的尾部缓冲（仅在设置了 stopSequences 时启用） */
    pendingContentBuf: string;
    finalContent: string;
    finalReasoning: string;
    stopMatched: boolean;
    finished: boolean;
    lastEventAt: number;
    quietTimer: ReturnType<typeof setTimeout> | null;
    debounceTimer: ReturnType<typeof setTimeout> | null;
    onDelta?: (delta: XiaoQStreamDelta) => void;
    resolve: (reason: "stop") => void;
    reject: (err: Error) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toSafeInt(value: unknown, fallback = 0): number {
    if (typeof value === "bigint") {
        return Number(value);
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return Math.trunc(value);
    }
    if (typeof value === "string" && value.trim() !== "") {
        const n = Number(value);
        if (Number.isFinite(n)) {
            return Math.trunc(n);
        }
    }
    return fallback;
}

function tryParseJsonObject(raw: unknown): Record<string, unknown> | null {
    if (typeof raw !== "string") {
        return null;
    }
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) {
        return null;
    }
    try {
        const parsed = JSON.parse(trimmed);
        return isRecord(parsed) ? parsed : null;
    }
    catch {
        return null;
    }
}

function getMsgAttrEntry(msgAttrs: unknown, key: number): Record<string, unknown> | null {
    if (msgAttrs instanceof Map) {
        const v = msgAttrs.get(key) ?? msgAttrs.get(String(key));
        return isRecord(v) ? v : null;
    }
    if (isRecord(msgAttrs)) {
        const v = msgAttrs[key] ?? msgAttrs[String(key)];
        return isRecord(v) ? v : null;
    }
    return null;
}

function extractMsgRecordsFromPush(payload: unknown): Record<string, unknown>[] {
    if (Array.isArray(payload)) {
        return payload.filter(isRecord);
    }
    if (!isRecord(payload)) {
        return [];
    }
    if (Array.isArray(payload.msgList)) {
        return payload.msgList.filter(isRecord);
    }
    if (isRecord(payload.msgRecord)) {
        return [payload.msgRecord];
    }
    if (typeof payload.msgId === "string" && payload.chatType !== undefined) {
        return [payload];
    }
    return [];
}

function extractQuoteUserSeqs(extraObj: Record<string, unknown> | null): string[] | null {
    if (!extraObj || !isRecord(extraObj.quoteRound)) {
        return null;
    }
    const seqs = extraObj.quoteRound.userSeqs;
    if (!Array.isArray(seqs) || seqs.length === 0) {
        return null;
    }
    return seqs.map(s => String(s));
}

export class XiaoQClient {
    private readonly activeTurns = new Map<string, ActiveTurn>();
    private readonly sessions = new Map<string, SessionEntry>();
    private unsubPush: (() => void) | null = null;
    private sweepTimer: ReturnType<typeof setInterval> | null = null;
    private inFlightCount = 0;
    private readonly waitQueue: Array<{
        resolve: () => void;
        reject: (err: Error) => void;
    }> = [];
    private disposed = false;

    constructor(private readonly env: PluginEnv) {}

    init(): void {
        if (this.unsubPush) {
            return;
        }
        this.unsubPush = this.env.ctx.ipc.onPush(
            /(?:^|\/)(?:onRecvMsg|onMsgInfoListUpdate|onAddSendMsg)$/i,
            (payload) => {
                if (this.activeTurns.size === 0) {
                    return;
                }
                const records = extractMsgRecordsFromPush(payload);
                for (const rec of records) {
                    if (toSafeInt(rec.chatType, -1) !== CHAT_TYPE_AI_ASSISTANT) {
                        continue;
                    }
                    const peerUid = typeof rec.peerUid === "string" ? rec.peerUid : "";
                    if (!peerUid) {
                        continue;
                    }
                    const turn = this.activeTurns.get(peerUid);
                    if (turn && !turn.finished) {
                        this.processMsgRecord(turn, rec);
                    }
                }
            },
        );

        this.sweepTimer = setInterval(() => {
            void this.sweepExpiredSessions();
        }, SESSION_SWEEP_INTERVAL_MS);
    }

    getActiveRequestCount(): number {
        return this.inFlightCount;
    }

    getActiveSessionCount(): number {
        return this.sessions.size;
    }

    listSessions(): XiaoQSessionSummary[] {
        const list: XiaoQSessionSummary[] = [];
        for (const s of this.sessions.values()) {
            list.push({
                key: s.key,
                chatId: s.chatId,
                turns: s.turns,
                createdAt: new Date(s.createdAt).toISOString(),
                lastUsedAt: new Date(s.lastUsedAt).toISOString(),
            });
        }
        list.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
        return list;
    }

    async deleteSession(key: string): Promise<boolean> {
        const entry = this.sessions.get(key);
        if (!entry) {
            return false;
        }
        this.sessions.delete(key);
        await this.cleanupTempChat(entry.peer);
        return true;
    }

    async clearAllSessions(): Promise<number> {
        const entries = Array.from(this.sessions.values());
        this.sessions.clear();
        for (const entry of entries) {
            await this.cleanupTempChat(entry.peer);
        }
        return entries.length;
    }

    dispose(): void {
        this.disposed = true;
        if (this.unsubPush) {
            this.unsubPush();
            this.unsubPush = null;
        }
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = null;
        }
        while (this.waitQueue.length > 0) {
            const waiter = this.waitQueue.shift();
            waiter?.reject(new Error("CloverXiaoQ 插件已卸载"));
        }
        for (const turn of this.activeTurns.values()) {
            this.abortTurn(turn, new Error("CloverXiaoQ 插件已卸载"));
        }
        this.activeTurns.clear();
        // Best-effort cleanup of temp sessions
        const sessionsToClean = Array.from(this.sessions.values());
        this.sessions.clear();
        for (const s of sessionsToClean) {
            void this.cleanupTempChat(s.peer);
        }
    }

    private async callService<T = unknown>(
        getter: string,
        method: string,
        args: unknown[] = [],
        timeoutMs = KERNEL_CALL_TIMEOUT_MS,
    ): Promise<T> {
        const { ctx } = this.env;
        if (!ctx.nt.isReady()) {
            throw new Error("QQ 尚未就绪，请先登录 QQ");
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
            const promise = Promise.resolve(
                ctx.nt.callWrapperService(getter, method, args),
            ) as Promise<T>;
            return await Promise.race([
                promise,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error(`${getter}.${method} 调用超时 (${timeoutMs}ms)`)),
                        timeoutMs,
                    );
                }),
            ]);
        }
        finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }

    private async acquireSlot(signal?: AbortSignal): Promise<void> {
        const maxConcurrent = this.env.config.get().behavior.maxConcurrent;
        if (this.inFlightCount < maxConcurrent) {
            this.inFlightCount++;
            return;
        }
        if (this.waitQueue.length >= 16) {
            const err = new Error("当前并发请求队列已满，请稍后重试") as Error & { statusCode?: number };
            err.statusCode = 429;
            throw err;
        }
        await new Promise<void>((resolve, reject) => {
            const entry = {
                resolve: () => {
                    signal?.removeEventListener("abort", onAbort);
                    this.inFlightCount++;
                    resolve();
                },
                reject: (err: Error) => {
                    signal?.removeEventListener("abort", onAbort);
                    reject(err);
                },
            };
            const onAbort = () => {
                const idx = this.waitQueue.indexOf(entry);
                if (idx >= 0) {
                    this.waitQueue.splice(idx, 1);
                }
                reject(new Error("请求已取消"));
            };
            if (signal?.aborted) {
                reject(new Error("请求已取消"));
                return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            this.waitQueue.push(entry);
        });
    }

    private releaseSlot(): void {
        this.inFlightCount = Math.max(0, this.inFlightCount - 1);
        const maxConcurrent = this.env.config.get().behavior.maxConcurrent;
        while (this.inFlightCount < maxConcurrent && this.waitQueue.length > 0) {
            const next = this.waitQueue.shift();
            if (next) {
                next.resolve();
                break;
            }
        }
    }

    private async createTempChat(): Promise<{ chatId: string; peer: XiaoQPeer }> {
        const raw = await this.callService<unknown>("getMsgService", "generateAIChat", []);
        let chatId = "";
        if (typeof raw === "string") {
            chatId = raw.trim();
        }
        else if (isRecord(raw)) {
            chatId = String(raw.chatId ?? raw.sessionId ?? raw.peerUid ?? "").trim();
        }
        if (!chatId || chatId === "10000") {
            throw new Error(`创建小Q临时会话失败: ${JSON.stringify(raw)}`);
        }
        return {
            chatId,
            peer: {
                chatType: CHAT_TYPE_AI_ASSISTANT,
                peerUid: chatId,
                guildId: "",
            },
        };
    }

    private async cleanupTempChat(peer: XiaoQPeer): Promise<void> {
        if (!this.env.config.get().behavior.autoCleanupTempSession) {
            return;
        }
        try {
            await this.callService("getRecentContactService", "deleteAIRecentContacts", [[peer]], 8000);
        }
        catch (err) {
            this.env.ctx.logger.debug(`cleanupTempChat(${peer.peerUid}) ignored: ${String(err)}`);
        }
    }

    private async stopGeneration(peer: XiaoQPeer, msgId: string): Promise<void> {
        if (!msgId) {
            return;
        }
        try {
            await this.callService("getMsgService", "stopGenerateMsg", [peer, msgId], 5000);
        }
        catch (err) {
            this.env.ctx.logger.debug(`stopGenerateMsg(${peer.peerUid}, ${msgId}) ignored: ${String(err)}`);
        }
    }

    private async sweepExpiredSessions(): Promise<void> {
        const ttlMs = this.env.config.get().behavior.sessionTtlMinutes * 60 * 1000;
        const now = Date.now();
        const expired: SessionEntry[] = [];
        for (const [key, entry] of this.sessions.entries()) {
            if (now - entry.lastUsedAt > ttlMs && !this.activeTurns.has(entry.chatId)) {
                this.sessions.delete(key);
                expired.push(entry);
            }
        }
        for (const entry of expired) {
            await this.cleanupTempChat(entry.peer);
        }
    }

    /**
     * 核心对外方法：发送一次 OpenAI 对话请求到 QQ 小Q，并实时流式回传增量文本/思考过程。
     */
    async chat(req: XiaoQChatRequest): Promise<XiaoQChatResult> {
        if (this.disposed) {
            throw new Error("CloverXiaoQ 服务已停止");
        }
        if (!this.env.ctx.nt.isReady()) {
            const err = new Error("QQ 尚未就绪，请先登录 QQ") as Error & { statusCode?: number };
            err.statusCode = 503;
            throw err;
        }

        if (req.useSession) {
            const sessionKey = (req.sessionKey || "default").trim() || "default";
            let entry = this.sessions.get(sessionKey);
            let isFirstTurn = false;
            if (!entry) {
                const created = await this.createTempChat();
                const now = Date.now();
                entry = {
                    key: sessionKey,
                    chatId: created.chatId,
                    peer: created.peer,
                    turns: 0,
                    createdAt: now,
                    lastUsedAt: now,
                    knownMsgIds: new Set<string>(),
                    tailQueue: Promise.resolve(),
                };
                this.sessions.set(sessionKey, entry);
                isFirstTurn = true;
            }

            // 同一 session 串行执行，避免多轮气泡串台
            const session = entry;
            let result!: XiaoQChatResult;
            let runError: unknown = null;
            const prevTail = session.tailQueue;
            let releaseTail!: () => void;
            session.tailQueue = new Promise<void>(r => {
                releaseTail = r;
            });

            await prevTail;
            try {
                const prompt = buildSessionTurnPrompt(req.messages, isFirstTurn || session.turns === 0);
                if (!prompt.trim()) {
                    const err = new Error("messages 中缺少有效的文本内容") as Error & { statusCode?: number };
                    err.statusCode = 400;
                    throw err;
                }
                result = await this.runTurn(session.chatId, session.peer, prompt, session.knownMsgIds, req);
                session.turns += 1;
                session.lastUsedAt = Date.now();
            }
            catch (err) {
                runError = err;
            }
            finally {
                releaseTail();
            }
            if (runError) {
                throw runError;
            }
            return result;
        }

        // Stateless 模式：每次独立临时会话，用完即清理
        const prompt = buildStatelessPrompt(req.messages);
        if (!prompt.trim()) {
            const err = new Error("messages 中缺少有效的文本内容") as Error & { statusCode?: number };
            err.statusCode = 400;
            throw err;
        }

        const { chatId, peer } = await this.createTempChat();
        const knownMsgIds = new Set<string>();
        try {
            return await this.runTurn(chatId, peer, prompt, knownMsgIds, req);
        }
        finally {
            void this.cleanupTempChat(peer);
        }
    }

    private async runTurn(
        chatId: string,
        peer: XiaoQPeer,
        prompt: string,
        knownMsgIds: Set<string>,
        req: XiaoQChatRequest,
    ): Promise<XiaoQChatResult> {
        await this.acquireSlot(req.signal);
        const startedAt = Date.now();
        const cfg = this.env.config.get().behavior;
        const citationMode = req.citationMode ?? cfg.citationMode;
        const includeReasoning = req.includeReasoning ?? cfg.includeReasoning;
        const timeoutMs = req.timeoutMs ?? cfg.timeoutSeconds * 1000;
        const stopSequences = (req.stopSequences ?? []).filter(s => typeof s === "string" && s.length > 0);
        const maxStopLen = stopSequences.reduce((m, s) => Math.max(m, s.length), 0);

        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let turn!: ActiveTurn;

        const onSignalAbort = () => {
            if (turn && !turn.finished) {
                const msgIdToStop = turn.latestAiMsgId || turn.userMsgId;
                void this.stopGeneration(peer, msgIdToStop);
                this.abortTurn(turn, new Error("客户端已取消请求"));
            }
        };

        try {
            const msgIdRaw = await this.callService<unknown>(
                "getMsgService",
                "generateMsgUniqueId",
                [CHAT_TYPE_AI_ASSISTANT, String(Date.now())],
            );
            const userMsgId = typeof msgIdRaw === "string" && msgIdRaw.trim()
                ? msgIdRaw.trim()
                : "0";
            if (userMsgId !== "0") {
                knownMsgIds.add(userMsgId);
            }

            const turnPromise = new Promise<"stop">((resolve, reject) => {
                turn = {
                    chatId,
                    peer,
                    userMsgId,
                    userMsgSeq: 0,
                    knownMsgIds,
                    citationMode,
                    includeReasoning,
                    chitChatQuietMs: cfg.chitChatQuietMs,
                    stopSequences,
                    maxStopLen,
                    bubbles: new Map<string, BubbleState>(),
                    latestAiMsgId: "",
                    hasEmittedAnyContent: false,
                    lastBubbleIdWithContent: "",
                    pendingContentBuf: "",
                    finalContent: "",
                    finalReasoning: "",
                    stopMatched: false,
                    finished: false,
                    lastEventAt: Date.now(),
                    quietTimer: null,
                    debounceTimer: null,
                    onDelta: req.onDelta,
                    resolve,
                    reject,
                };
            });

            this.activeTurns.set(chatId, turn);

            if (req.signal) {
                if (req.signal.aborted) {
                    onSignalAbort();
                }
                else {
                    req.signal.addEventListener("abort", onSignalAbort, { once: true });
                }
            }

            timeoutTimer = setTimeout(() => {
                if (!turn.finished) {
                    void this.stopGeneration(peer, turn.latestAiMsgId || turn.userMsgId);
                    if (turn.finalContent.length > 0 || turn.pendingContentBuf.length > 0) {
                        this.finishTurn(turn);
                    }
                    else {
                        const err = new Error(`等待小Q回复超时 (${Math.round(timeoutMs / 1000)}s)`) as Error & { statusCode?: number };
                        err.statusCode = 504;
                        this.abortTurn(turn, err);
                    }
                }
            }, timeoutMs);

            // 兜底轮询：若无任何窗口活跃导致 IPC push 缺失，通过 getMsgs 补拉状态
            pollTimer = setInterval(() => {
                if (turn.finished) {
                    return;
                }
                if (Date.now() - turn.lastEventAt < FALLBACK_POLL_IDLE_MS) {
                    return;
                }
                void this.callService<unknown>("getMsgService", "getMsgs", [peer, "0", 12, true], 5000)
                    .then(res => {
                        if (turn.finished || !isRecord(res) || !Array.isArray(res.msgList)) {
                            return;
                        }
                        for (const rec of res.msgList) {
                            if (isRecord(rec)) {
                                this.processMsgRecord(turn, rec);
                            }
                        }
                    })
                    .catch(() => {});
            }, FALLBACK_POLL_INTERVAL_MS);

            // 使用 sendTempAIAssistantMsg：不覆盖用户主会话 lastChatId，不污染小Q最近会话列表
            const sendElements = [{
                elementType: 1,
                elementId: "",
                textElement: {
                    content: prompt,
                    atType: 0,
                    atUid: "",
                    atTinyId: "",
                    atNtUid: "",
                },
            }];

            const sendRes = await this.callService<unknown>(
                "getAIService",
                "sendTempAIAssistantMsg",
                [{
                    msgId: userMsgId,
                    peer,
                    msgElements: sendElements,
                    msgAttributeInfos: new Map<number, unknown>(),
                    scene: 1,
                }],
            );

            if (isRecord(sendRes)) {
                const code = toSafeInt(sendRes.result, 0);
                if (code !== 0) {
                    const errMsg = String(sendRes.errMsg ?? "");
                    throw new Error(`向小Q发送消息失败 (code=${code}${errMsg ? `: ${errMsg}` : ""})`);
                }
            }

            await turnPromise;

            // 把本轮已见 AI msgId 记录进 session，防止后续轮次重复消费
            for (const aiMsgId of turn.bubbles.keys()) {
                knownMsgIds.add(aiMsgId);
            }

            const promptTokens = estimateTokens(prompt);
            const completionTokens = estimateTokens(turn.finalContent)
                + (includeReasoning ? estimateTokens(turn.finalReasoning) : 0);

            return {
                content: turn.finalContent,
                reasoningContent: includeReasoning ? turn.finalReasoning : "",
                finishReason: "stop",
                promptTokens,
                completionTokens,
                totalTokens: promptTokens + completionTokens,
                chatId,
                durationMs: Date.now() - startedAt,
            };
        }
        finally {
            if (req.signal) {
                req.signal.removeEventListener("abort", onSignalAbort);
            }
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
            }
            if (pollTimer) {
                clearInterval(pollTimer);
            }
            if (turn) {
                this.clearTurnTimers(turn);
            }
            this.activeTurns.delete(chatId);
            this.releaseSlot();
        }
    }

    private clearTurnTimers(turn: ActiveTurn): void {
        if (turn.quietTimer) {
            clearTimeout(turn.quietTimer);
            turn.quietTimer = null;
        }
        if (turn.debounceTimer) {
            clearTimeout(turn.debounceTimer);
            turn.debounceTimer = null;
        }
    }

    private emitContentChunk(turn: ActiveTurn, chunk: string): void {
        if (!chunk || turn.finished) {
            return;
        }
        if (turn.stopSequences.length === 0) {
            turn.finalContent += chunk;
            turn.onDelta?.({ content: chunk });
            return;
        }

        // 支持 OpenAI stop 序列：匹配命中时立即截断并中止生成
        turn.pendingContentBuf += chunk;
        let earliestIdx = -1;
        for (const seq of turn.stopSequences) {
            const idx = turn.pendingContentBuf.indexOf(seq);
            if (idx >= 0 && (earliestIdx === -1 || idx < earliestIdx)) {
                earliestIdx = idx;
            }
        }
        if (earliestIdx >= 0) {
            const safePrefix = turn.pendingContentBuf.slice(0, earliestIdx);
            turn.pendingContentBuf = "";
            if (safePrefix) {
                turn.finalContent += safePrefix;
                turn.onDelta?.({ content: safePrefix });
            }
            turn.stopMatched = true;
            void this.stopGeneration(turn.peer, turn.latestAiMsgId || turn.userMsgId);
            this.finishTurn(turn);
            return;
        }

        const keepTail = Math.max(0, turn.maxStopLen - 1);
        if (turn.pendingContentBuf.length > keepTail) {
            const flushable = turn.pendingContentBuf.slice(0, turn.pendingContentBuf.length - keepTail);
            turn.pendingContentBuf = turn.pendingContentBuf.slice(turn.pendingContentBuf.length - keepTail);
            if (flushable) {
                turn.finalContent += flushable;
                turn.onDelta?.({ content: flushable });
            }
        }
    }

    private flushPendingContent(turn: ActiveTurn): void {
        if (!turn.stopMatched && turn.pendingContentBuf) {
            const tail = turn.pendingContentBuf;
            turn.pendingContentBuf = "";
            turn.finalContent += tail;
            turn.onDelta?.({ content: tail });
        }
    }

    private finishTurn(turn: ActiveTurn): void {
        if (turn.finished) {
            return;
        }
        this.flushPendingContent(turn);
        turn.finished = true;
        this.clearTurnTimers(turn);
        turn.resolve("stop");
    }

    private abortTurn(turn: ActiveTurn, err: Error): void {
        if (turn.finished) {
            return;
        }
        turn.finished = true;
        this.clearTurnTimers(turn);
        turn.reject(err);
    }

    private processMsgRecord(turn: ActiveTurn, rec: Record<string, unknown>): void {
        if (turn.finished) {
            return;
        }
        const msgId = typeof rec.msgId === "string" ? rec.msgId : String(rec.msgId ?? "");
        const msgSeq = toSafeInt(rec.msgSeq, 0);
        const sendType = toSafeInt(rec.sendType, -1);

        // 记录我方发送消息的服务端 msgSeq，用于后续精确匹配 quoteRound.userSeqs
        if (msgId === turn.userMsgId) {
            if (msgSeq > 0) {
                turn.userMsgSeq = msgSeq;
            }
            return;
        }

        // 跳过自己发出的消息或历史轮次已知消息
        if (sendType === 1 || !msgId || turn.knownMsgIds.has(msgId)) {
            return;
        }
        if (turn.userMsgSeq > 0 && msgSeq > 0 && msgSeq <= turn.userMsgSeq) {
            return;
        }

        // 读取 msgAttrs[16] (adelieMsgAttr.msgPushStatus) 与 msgAttrs[26] (aiAssistantExtInfo)
        const attr16 = getMsgAttrEntry(rec.msgAttrs, 16);
        const adelieAttr = attr16 && isRecord(attr16.adelieMsgAttr) ? attr16.adelieMsgAttr : null;
        const pushStatus = adelieAttr ? toSafeInt(adelieAttr.msgPushStatus, 0) : 0;

        const attr26 = getMsgAttrEntry(rec.msgAttrs, 26);
        const aiExt26 = attr26 && isRecord(attr26.aiAssistantExtInfo) ? attr26.aiAssistantExtInfo : null;
        const ext26Obj = tryParseJsonObject(aiExt26?.extraInfo);

        // 检查 quoteRound.userSeqs 是否指向其他轮次
        if (turn.userMsgSeq > 0) {
            const seqs26 = extractQuoteUserSeqs(ext26Obj);
            if (seqs26 && !seqs26.includes(String(turn.userMsgSeq))) {
                return;
            }
        }

        const elements = Array.isArray(rec.elements) ? rec.elements.filter(isRecord) : [];

        // 快速预扫 elements 中的 quoteRound，避免多轮复用会话混入旧轮次迟到更新
        let hasAgentEnd = false;
        let isChitChat: boolean | null = typeof ext26Obj?.isChitChat === "boolean" ? ext26Obj.isChitChat : null;
        let isChitChatEnd = Boolean(ext26Obj?.isChitChatEnd);

        const reasoningParts: string[] = [];
        const contentParts: string[] = [];

        for (const el of elements) {
            if (toSafeInt(el.elementType, 0) !== 14 || !isRecord(el.markdownElement)) {
                continue;
            }
            const md = el.markdownElement;
            const mdExtInfo = isRecord(md.mdExtInfo) ? md.mdExtInfo : null;
            const aiInfo = mdExtInfo && isRecord(mdExtInfo.aiAssistantInfo)
                ? mdExtInfo.aiAssistantInfo
                : null;
            const stage = typeof aiInfo?.stage === "string" ? aiInfo.stage : "";
            const attrRaw = typeof aiInfo?.attribute === "string" ? aiInfo.attribute : "";
            const extraObj = tryParseJsonObject(aiInfo?.extraInfo);

            if (turn.userMsgSeq > 0) {
                const elSeqs = extractQuoteUserSeqs(extraObj);
                if (elSeqs && !elSeqs.includes(String(turn.userMsgSeq))) {
                    return;
                }
            }

            if (typeof extraObj?.isChitChat === "boolean") {
                isChitChat = extraObj.isChitChat;
            }
            if (extraObj?.isChitChatEnd === true) {
                isChitChatEnd = true;
            }

            const rawContent = typeof md.content === "string" ? md.content : "";

            if (stage === "agent_end") {
                hasAgentEnd = true;
                continue;
            }
            if (stage === "tool") {
                continue;
            }
            if (stage === "reasoning_content") {
                if (rawContent) {
                    reasoningParts.push(rawContent);
                }
                continue;
            }
            // stage === "content" 或常规 markdown
            if (rawContent) {
                const cleaned = cleanXiaoQMarkdownChunk(rawContent, attrRaw, turn.citationMode);
                if (cleaned) {
                    contentParts.push(cleaned);
                }
            }
        }

        turn.lastEventAt = Date.now();
        turn.latestAiMsgId = msgId;

        let bubble = turn.bubbles.get(msgId);
        if (!bubble) {
            bubble = {
                msgId,
                emittedReasoning: "",
                emittedContent: "",
                hasAgentEnd: false,
                isChitChat: null,
                isChitChatEnd: false,
                pushStatus: 0,
            };
            turn.bubbles.set(msgId, bubble);
            // 收到新气泡时取消上一气泡的闲聊静默定时
            if (turn.quietTimer) {
                clearTimeout(turn.quietTimer);
                turn.quietTimer = null;
            }
        }

        if (pushStatus > 0) {
            bubble.pushStatus = pushStatus;
        }
        if (hasAgentEnd) {
            bubble.hasAgentEnd = true;
        }
        if (isChitChat !== null) {
            bubble.isChitChat = isChitChat;
        }
        if (isChitChatEnd) {
            bubble.isChitChatEnd = true;
        }

        // 1) 流式增量输出 reasoning_content
        const fullReasoning = reasoningParts.join("");
        if (fullReasoning.length > bubble.emittedReasoning.length) {
            const delta = fullReasoning.startsWith(bubble.emittedReasoning)
                ? fullReasoning.slice(bubble.emittedReasoning.length)
                : fullReasoning;
            bubble.emittedReasoning = fullReasoning;
            if (delta && turn.includeReasoning) {
                turn.finalReasoning += delta;
                turn.onDelta?.({ reasoningContent: delta });
            }
        }

        // 2) 流式增量输出正文 content
        const fullContent = contentParts.join("");
        if (fullContent.length > bubble.emittedContent.length) {
            const delta = fullContent.startsWith(bubble.emittedContent)
                ? fullContent.slice(bubble.emittedContent.length)
                : fullContent;
            bubble.emittedContent = fullContent;
            if (delta) {
                if (
                    turn.hasEmittedAnyContent
                    && turn.lastBubbleIdWithContent
                    && turn.lastBubbleIdWithContent !== msgId
                ) {
                    this.emitContentChunk(turn, "\n\n");
                }
                turn.hasEmittedAnyContent = true;
                turn.lastBubbleIdWithContent = msgId;
                this.emitContentChunk(turn, delta);
                if (turn.finished) {
                    return;
                }
            }
        }

        // 3) 结束条件判定（完全对齐实时抓包协议）
        // 3a. 闲聊模式明确标记最后一个气泡结束（可能是文字或表情包）
        if (bubble.isChitChatEnd) {
            this.finishTurn(turn);
            return;
        }

        // 3b. 被服务端或 stopGenerateMsg 中断（3=kMainInterrupt, 6=kPromptInterrupt）
        if (pushStatus === 3 || pushStatus === 6) {
            this.finishTurn(turn);
            return;
        }

        // 3c. 普通问答模式：agent_end 且 isChitChat === false，主回答已完整结束，无需等待后续推荐问（kPromptDoing/Suc）
        if (bubble.hasAgentEnd && bubble.isChitChat === false) {
            this.finishTurn(turn);
            return;
        }

        // 3d. 闲聊多气泡模式：当前气泡结束后开启短静默窗口，等待下一气泡或 isChitChatEnd
        const bubbleMainDone = bubble.hasAgentEnd || pushStatus === 2 || pushStatus === 4 || pushStatus === 5;
        if (bubbleMainDone && bubble.isChitChat === true) {
            if (turn.quietTimer) {
                clearTimeout(turn.quietTimer);
            }
            turn.quietTimer = setTimeout(() => {
                this.finishTurn(turn);
            }, turn.chitChatQuietMs);
            return;
        }

        // 3e. 兜底：若某个回复未携带 isChitChat 字段且主推送状态已完成（2/4/5），短防抖后完成
        if (bubbleMainDone && bubble.isChitChat === null) {
            if (turn.debounceTimer) {
                clearTimeout(turn.debounceTimer);
            }
            turn.debounceTimer = setTimeout(() => {
                this.finishTurn(turn);
            }, NON_AGENT_END_DEBOUNCE_MS);
        }
    }
}
