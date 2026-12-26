import type { CitationMode } from "../shared";

export interface OpenAIMessageContentPart {
    type?: string;
    text?: string;
    image_url?: string | { url?: string };
}

export interface OpenAIChatMessage {
    role: string;
    content: string | OpenAIMessageContentPart[] | null | undefined;
    name?: string;
}

interface QRefDataItem {
    title?: string;
    sourceName?: string;
    url?: string;
}

interface QRefAttrEntry {
    type?: string;
    refLabel?: string;
    data?: QRefDataItem[];
}

const QAGENT_LINK_RE = /\[([^\]]*)\]\(qagent:\/\/markdown\/node\?([^)\s]+)\)/g;

function parseAttributeMap(attributeRaw: string): Record<string, QRefAttrEntry> {
    if (!attributeRaw || !attributeRaw.trim().startsWith("{")) {
        return {};
    }
    try {
        const parsed = JSON.parse(attributeRaw);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            return parsed as Record<string, QRefAttrEntry>;
        }
    }
    catch {}
    return {};
}

function escapeMarkdownLabel(label: string): string {
    return label.replace(/[\[\]()\r\n]/g, " ").replace(/\s+/g, " ").trim();
}

function formatQRefNode(entry: QRefAttrEntry | undefined, mode: CitationMode): string {
    if (mode === "strip" || !entry || !Array.isArray(entry.data) || entry.data.length === 0) {
        return "";
    }
    const links: string[] = [];
    for (const item of entry.data) {
        const url = typeof item.url === "string" ? item.url.trim() : "";
        if (!url || !/^https?:\/\//i.test(url)) {
            continue;
        }
        const rawLabel = (typeof item.sourceName === "string" && item.sourceName.trim())
            || (typeof item.title === "string" && item.title.trim())
            || "来源";
        const label = escapeMarkdownLabel(rawLabel).slice(0, 24) || "来源";
        links.push(`[${label}](${url})`);
    }
    if (links.length === 0) {
        return "";
    }
    return ` (${links.join(" / ")})`;
}

/**
 * 清理单个 QQ 小Q markdownElement 中的 `qagent://markdown/node?...` 私有协议节点：
 * - `type=qref`: 按 citationMode 转为标准 Markdown 链接或移除
 * - `type=qui`: 私有交互卡片占位符，移除
 * - 其他（如 `type=quser`）：保留可见文本标签
 */
export function cleanXiaoQMarkdownChunk(
    rawContent: string,
    attributeRaw: string,
    citationMode: CitationMode,
): string {
    if (!rawContent) {
        return "";
    }
    if (!rawContent.includes("qagent://")) {
        return rawContent;
    }

    const attrMap = parseAttributeMap(attributeRaw);
    return rawContent.replace(QAGENT_LINK_RE, (_full, label: string, queryStr: string) => {
        const params = new URLSearchParams(queryStr);
        const nodeType = (params.get("type") ?? "").toLowerCase();
        const nodeId = params.get("id") ?? "";

        if (nodeType === "qref") {
            return formatQRefNode(attrMap[nodeId], citationMode);
        }
        if (nodeType === "qui") {
            return "";
        }
        // e.g. quser / qmsg / custom label node
        return label || "";
    });
}

/**
 * 将 OpenAI 兼容的 `message.content`（字符串或数组分片）规范为纯文本。
 */
export function extractOpenAIMessageText(
    content: OpenAIChatMessage["content"],
): string {
    if (typeof content === "string") {
        return content;
    }
    if (!Array.isArray(content)) {
        return "";
    }
    const parts: string[] = [];
    for (const part of content) {
        if (!part || typeof part !== "object") {
            continue;
        }
        if (part.type === "text" && typeof part.text === "string") {
            parts.push(part.text);
        }
        else if (typeof part.text === "string" && !part.type) {
            parts.push(part.text);
        }
        else if (part.type === "image_url") {
            parts.push("[图片]");
        }
    }
    return parts.join("\n");
}

function roleLabel(role: string): string {
    switch (role.toLowerCase()) {
        case "system":
        case "developer":
            return "System";
        case "assistant":
            return "Assistant";
        case "tool":
            return "Tool";
        default:
            return "User";
    }
}

/**
 * 为无状态模式 (`xiaoq`) 将 OpenAI `messages[]` 拼装成发送给小Q的单条提示词。
 * - 单条普通 user 消息直接原样发送，避免不必要的包装干扰。
 * - 包含 system/developer 指令或多轮历史时，用清晰分隔格式拼装上下文。
 */
export function buildStatelessPrompt(messages: OpenAIChatMessage[]): string {
    const normalized = messages
        .map(m => ({
            role: String(m.role || "user").toLowerCase(),
            text: extractOpenAIMessageText(m.content).trim(),
        }))
        .filter(m => m.text.length > 0);

    if (normalized.length === 0) {
        return "";
    }

    if (normalized.length === 1 && normalized[0].role === "user") {
        return normalized[0].text;
    }

    const systemParts: string[] = [];
    const dialogue: Array<{ role: string; text: string }> = [];
    for (const msg of normalized) {
        if (msg.role === "system" || msg.role === "developer") {
            systemParts.push(msg.text);
        }
        else {
            dialogue.push(msg);
        }
    }

    // 只有 system + 一条 user 时，结构非常干净
    if (dialogue.length === 1 && dialogue[0].role === "user" && systemParts.length > 0) {
        return [
            "[系统设定]",
            systemParts.join("\n\n"),
            "",
            "[用户消息]",
            dialogue[0].text,
        ].join("\n");
    }

    const sections: string[] = [];
    if (systemParts.length > 0) {
        sections.push(`[系统设定]\n${systemParts.join("\n\n")}`);
    }
    if (dialogue.length > 0) {
        const last = dialogue[dialogue.length - 1];
        const history = dialogue.slice(0, -1);
        if (history.length > 0) {
            const historyText = history
                .map(m => `${roleLabel(m.role)}:\n${m.text}`)
                .join("\n\n");
            sections.push(`[历史对话]\n${historyText}`);
        }
        if (last.role === "user") {
            sections.push(`[当前问题]\n${last.text}`);
        }
        else {
            sections.push(`[当前上下文]\n${roleLabel(last.role)}:\n${last.text}\n\n请继续回复。`);
        }
    }
    return sections.join("\n\n");
}

/**
 * 为有状态会话模式 (`xiaoq-session`) 构造本轮发送文本：
 * - 会话首轮：携带 system 指令（如有）+ 最新 user 消息（或完整消息）。
 * - 后续轮次：只发最新一条 user 消息，由小Q服务端维护原生多轮上下文。
 */
export function buildSessionTurnPrompt(
    messages: OpenAIChatMessage[],
    isFirstTurn: boolean,
): string {
    if (isFirstTurn) {
        return buildStatelessPrompt(messages);
    }
    for (let i = messages.length - 1; i >= 0; i--) {
        const role = String(messages[i].role || "").toLowerCase();
        if (role === "user") {
            const text = extractOpenAIMessageText(messages[i].content).trim();
            if (text) {
                return text;
            }
        }
    }
    return buildStatelessPrompt(messages);
}

/**
 * 轻量级中英文混合 Token 估算（用于 OpenAI usage 统计）。
 */
export function estimateTokens(text: string): number {
    if (!text) {
        return 0;
    }
    let cjk = 0;
    let nonCjk = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0x2E80 && code <= 0x9FFF) {
            cjk++;
        }
        else {
            nonCjk++;
        }
    }
    return Math.max(1, Math.ceil(cjk * 1.15 + nonCjk / 3.8));
}
