import type {
    CitationMode,
    CloverXiaoQConfig,
    DeepPartial,
    PluginStatus,
    XiaoQAuditLogEntry,
    XiaoQServerStatusResult,
    XiaoQSessionSummary,
    XiaoQTestChatResult,
} from "../shared";

import { ui } from "clover:renderer";
import { PLUGIN_NAME, PLUGIN_VERSION, XIAOQ_MODELS } from "../shared";
import { rendererLog, xiaoqApi } from "./bridge-client";

const { alert, button, group, numberInput, row, select, tag, toggle } = ui.components;

const PLUGIN_LOGO_SVG = `<svg viewBox="0 0 20 20" width="20" height="20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.45"/><path d="M7.2 10.2c0-1.55 1.25-2.8 2.8-2.8s2.8 1.25 2.8 2.8-1.25 2.8-2.8 2.8-2.8-1.25-2.8-2.8Z" stroke="currentColor" stroke-width="1.35"/><path d="m12.3 12.5 2.5 2.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>`;

function createValueSpan(text: string): HTMLSpanElement {
    const span = document.createElement("span");
    span.className = "clovernt-row__value";
    span.textContent = text;
    span.title = text;
    return span;
}

function formatClockTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {
        return iso;
    }
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
}

export function registerXiaoQSettingsPage(): () => void {
    return ui.registerSettingsPage({
        id: `${PLUGIN_NAME}:settings`,
        plugin: PLUGIN_NAME,
        title: PLUGIN_NAME,
        description: "本地 QQ 小Q OpenAI 接口服务",
        icon: PLUGIN_LOGO_SVG,
        placement: "panel",
        order: 23,
        async render(container) {
            let disposed = false;
            let busy = false;
            let testing = false;
            let cfg: CloverXiaoQConfig = await xiaoqApi.getConfig();
            let pluginStatus: PluginStatus | null = null;
            let serverStatus: XiaoQServerStatusResult | null = null;
            let sessions: XiaoQSessionSummary[] = [];
            let auditLogs: XiaoQAuditLogEntry[] = [];
            let lastTestResult: XiaoQTestChatResult | null = null;
            let unsubConfig: (() => void) | null = null;

            const loadAll = async (): Promise<void> => {
                const [st, srv, sess, logs] = await Promise.all([
                    xiaoqApi.getStatus().catch(err => {
                        rendererLog.warn(`Failed to load plugin status: ${String(err)}`);
                        return null;
                    }),
                    xiaoqApi.getServerStatus().catch(err => {
                        rendererLog.warn(`Failed to load server status: ${String(err)}`);
                        return null;
                    }),
                    xiaoqApi.getSessions().catch(err => {
                        rendererLog.warn(`Failed to load sessions: ${String(err)}`);
                        return null;
                    }),
                    xiaoqApi.getAuditLogs().catch(err => {
                        rendererLog.warn(`Failed to load audit logs: ${String(err)}`);
                        return null;
                    }),
                ]);
                if (st)
                    pluginStatus = st;
                if (srv)
                    serverStatus = srv;
                if (sess)
                    sessions = sess;
                if (logs)
                    auditLogs = logs;
            };

            await loadAll();
            if (disposed || !container.isConnected) {
                return () => {
                    disposed = true;
                };
            }

            const applyPatch = async (
                partial: DeepPartial<CloverXiaoQConfig>,
                toastOk?: string,
            ): Promise<void> => {
                try {
                    cfg = await xiaoqApi.patchConfig(partial);
                    if (toastOk) {
                        ui.toast(toastOk, "success");
                    }
                    if (!disposed) {
                        renderContent();
                    }
                    window.setTimeout(() => {
                        void xiaoqApi.getServerStatus().then(st => {
                            if (!disposed) {
                                serverStatus = st;
                                renderContent();
                            }
                        }).catch(() => {});
                    }, 260);
                }
                catch (err) {
                    rendererLog.error(`Failed to patch config: ${String(err)}`);
                    ui.toast("保存设置失败", "error");
                }
            };

            const renderContent = (): void => {
                const srv = cfg.server;
                const bhv = cfg.behavior;
                const baseUrl = serverStatus?.baseUrl || `http://127.0.0.1:${srv.port}/v1`;
                const chatUrl = serverStatus?.chatCompletionsUrl || `${baseUrl}/chat/completions`;
                const apiKey = serverStatus?.apiKey || srv.apiKey;
                const running = Boolean(serverStatus?.running);

                const statusTag = srv.enabled
                    ? (running
                            ? tag(`运行中 · :${serverStatus?.port ?? srv.port}`, "ok", baseUrl)
                            : tag(serverStatus?.error ? "启动失败" : "启动中", serverStatus?.error ? "error" : "warn", serverStatus?.error || ""))
                    : tag("已关闭", "grey");

                const refreshBtn = document.createElement("button");
                refreshBtn.type = "button";
                refreshBtn.className = "clovernt-group__action";
                refreshBtn.textContent = "刷新";
                refreshBtn.addEventListener("click", () => {
                    if (busy || disposed)
                        return;
                    busy = true;
                    renderContent();
                    void loadAll().finally(() => {
                        busy = false;
                        if (!disposed)
                            renderContent();
                    });
                });

                const runtimeStats = `进行中 ${serverStatus?.activeRequests ?? 0} · 活跃会话 ${serverStatus?.activeSessions ?? 0} · 累计调用 ${serverStatus?.totalRequests ?? 0}`;

                const testRowTail = button(testing ? "测试中..." : "发送测试", {
                    variant: "secondary",
                    disabled: testing || busy || !pluginStatus?.qqReady,
                    onClick: () => {
                        if (testing || disposed)
                            return;
                        testing = true;
                        lastTestResult = null;
                        renderContent();
                        void xiaoqApi.runTestChat("你好，请用一句话简单介绍一下自己。")
                            .then(res => {
                                if (disposed)
                                    return;
                                lastTestResult = res;
                                ui.toast(
                                    res.ok ? `测试成功 (${res.durationMs}ms)` : `测试失败: ${res.error ?? ""}`,
                                    res.ok ? "success" : "error",
                                );
                                return xiaoqApi.getAuditLogs().then(logs => {
                                    if (!disposed)
                                        auditLogs = logs;
                                });
                            })
                            .catch(err => {
                                if (!disposed) {
                                    lastTestResult = { ok: false, durationMs: 0, error: String(err) };
                                    ui.toast("测试调用异常", "error");
                                }
                            })
                            .finally(() => {
                                testing = false;
                                if (!disposed)
                                    renderContent();
                            });
                    },
                });

                const testBanner = lastTestResult
                    ? (() => {
                            if (!lastTestResult.ok) {
                                return alert({
                                    tone: "error",
                                    block: true,
                                    text: `测试失败 (${lastTestResult.durationMs}ms)：${lastTestResult.error ?? "未知错误"}`,
                                });
                            }
                            const box = document.createElement("div");
                            box.style.cssText = [
                                "margin:6px 14px 10px",
                                "padding:10px 12px",
                                "border-radius:8px",
                                "border:1px solid var(--border_standard, rgba(128,128,128,0.22))",
                                "background:var(--bg_bottom_light, rgba(128,128,128,0.06))",
                                "font-size:12px",
                                "line-height:1.55",
                                "white-space:pre-wrap",
                                "word-break:break-word",
                            ].join(";");
                            box.textContent = `测试通过 (${lastTestResult.durationMs}ms)：\n${lastTestResult.reply ?? ""}`;
                            return box;
                        })()
                    : null;

                const statusGroup = group("运行状态", [
                    row({
                        title: [
                            "插件环境",
                            tag(`v${pluginStatus?.pluginVersion ?? PLUGIN_VERSION}`, "blue"),
                            tag(pluginStatus?.mode ?? "desktop", "grey"),
                        ],
                        tip: pluginStatus
                            ? `CloverCore ${pluginStatus.coreVersion} · QQ ${pluginStatus.qqVersion}`
                            : "正在读取运行环境...",
                        tail: statusTag,
                    }),
                    row({
                        title: "小Q 账号状态",
                        tip: pluginStatus?.qqReady
                            ? `账号 ${pluginStatus.selfNickname || pluginStatus.selfUin || "已登录"} ｜ ${runtimeStats}`
                            : "登录 QQ 后自动就绪",
                        wrapTip: true,
                        tail: tag(
                            pluginStatus?.qqReady ? "已就绪" : "未就绪",
                            pluginStatus?.qqReady ? "ok" : "warn",
                        ),
                    }),
                    row({
                        title: "连通性测试",
                        tip: "向小Q发送一条临时测试消息并在完成后自动清理，不影响主聊天记录",
                        wrapTip: true,
                        tail: testRowTail,
                    }),
                    testBanner,
                ], { extra: refreshBtn });

                const buildCurlSnippet = (): string => {
                    const authLine = srv.requireAuth && apiKey
                        ? `  -H "Authorization: Bearer ${apiKey}" \\\n`
                        : "";
                    return [
                        `curl -N ${chatUrl} \\`,
                        `  -H "Content-Type: application/json" \\`,
                        `${authLine}  -d '{"model":"${XIAOQ_MODELS.STATELESS}","stream":true,"messages":[{"role":"user","content":"你好，用一句话介绍一下自己"}]}'`,
                    ].join("\n");
                };

                const buildSdkSnippet = (): string => {
                    return [
                        `import OpenAI from "openai";`,
                        ``,
                        `const client = new OpenAI({`,
                        `  baseURL: "${baseUrl}",`,
                        `  apiKey: "${srv.requireAuth && apiKey ? apiKey : "not-needed"}",`,
                        `});`,
                        ``,
                        `const resp = await client.chat.completions.create({`,
                        `  model: "${XIAOQ_MODELS.STATELESS}",`,
                        `  messages: [{ role: "user", content: "你好！" }],`,
                        `  stream: true,`,
                        `});`,
                    ].join("\n");
                };

                const keyTail = document.createElement("div");
                keyTail.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap";
                const keyPreview = apiKey
                    ? `${apiKey.slice(0, 12)}••••${apiKey.slice(-4)}`
                    : "未生成";
                keyTail.append(
                    createValueSpan(keyPreview),
                    button("复制", {
                        variant: "secondary",
                        disabled: !srv.enabled || !srv.requireAuth || !apiKey || busy,
                        onClick: () => {
                            void navigator.clipboard.writeText(apiKey)
                                .then(() => ui.toast("已复制 API Key", "success"))
                                .catch(() => ui.toast("复制失败", "error"));
                        },
                    }),
                    button("重新生成", {
                        variant: "secondary",
                        disabled: !srv.enabled || !srv.requireAuth || busy,
                        onClick: () => {
                            if (busy || disposed)
                                return;
                            busy = true;
                            renderContent();
                            void xiaoqApi.regenerateKey()
                                .then(st => {
                                    if (!disposed) {
                                        serverStatus = st;
                                        cfg = { ...cfg, server: { ...cfg.server, apiKey: st.apiKey } };
                                        ui.toast("已生成新 API Key，请同步更新客户端配置", "success");
                                    }
                                })
                                .catch(() => ui.toast("生成 API Key 失败", "error"))
                                .finally(() => {
                                    busy = false;
                                    if (!disposed)
                                        renderContent();
                                });
                        },
                    }),
                );

                const actionBar = document.createElement("div");
                actionBar.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 14px";
                actionBar.append(
                    button("复制 Base URL", {
                        variant: "primary",
                        disabled: !srv.enabled || busy,
                        onClick: () => {
                            void navigator.clipboard.writeText(baseUrl)
                                .then(() => ui.toast(`已复制 ${baseUrl}`, "success"))
                                .catch(() => ui.toast("复制失败", "error"));
                        },
                    }),
                    button("复制 curl 命令", {
                        variant: "secondary",
                        disabled: !srv.enabled || busy,
                        onClick: () => {
                            void navigator.clipboard.writeText(buildCurlSnippet())
                                .then(() => ui.toast("已复制 curl 测试命令", "success"))
                                .catch(() => ui.toast("复制失败", "error"));
                        },
                    }),
                    button("复制 SDK 示例", {
                        variant: "secondary",
                        disabled: !srv.enabled || busy,
                        onClick: () => {
                            void navigator.clipboard.writeText(buildSdkSnippet())
                                .then(() => ui.toast("已复制 OpenAI SDK 示例", "success"))
                                .catch(() => ui.toast("复制失败", "error"));
                        },
                    }),
                    button("重启服务", {
                        variant: "secondary",
                        disabled: !srv.enabled || busy,
                        onClick: () => {
                            if (busy || disposed)
                                return;
                            busy = true;
                            renderContent();
                            void xiaoqApi.restartServer()
                                .then(st => {
                                    if (!disposed) {
                                        serverStatus = st;
                                        ui.toast(
                                            st.running
                                                ? `服务已重启 (${st.baseUrl})`
                                                : (st.error || "服务已停止"),
                                            st.running ? "success" : "info",
                                        );
                                    }
                                })
                                .catch(() => ui.toast("重启服务失败", "error"))
                                .finally(() => {
                                    busy = false;
                                    if (!disposed)
                                        renderContent();
                                });
                        },
                    }),
                );

                const serverGroup = group("API 服务", [
                    row({
                        title: "启用本地 OpenAI 接口",
                        tip: "仅监听 127.0.0.1，供本机客户端与 OpenAI SDK 直接调用 QQ 小Q",
                        wrapTip: true,
                        tail: toggle({
                            checked: srv.enabled,
                            onChange: enabled => {
                                void applyPatch({ server: { enabled } });
                            },
                        }),
                    }),
                    serverStatus?.error
                        ? alert({
                                tone: "error",
                                block: true,
                                text: serverStatus.error,
                            })
                        : null,
                    row({
                        title: "接口地址",
                        tip: `对话端点：${chatUrl}`,
                        wrapTip: true,
                        disabled: !srv.enabled,
                        tail: createValueSpan(baseUrl),
                    }),
                    row({
                        title: "监听端口",
                        tip: "仅本机回环可访问（1024–65535），修改后自动重启服务",
                        disabled: !srv.enabled,
                        tail: numberInput({
                            value: srv.port,
                            min: 1024,
                            max: 65535,
                            step: 1,
                            width: "96px",
                            disabled: !srv.enabled,
                            onChange: port => {
                                if (port >= 1024 && port <= 65535 && port !== srv.port) {
                                    void applyPatch({ server: { port } });
                                }
                            },
                        }),
                    }),
                    row({
                        title: "API Key 认证",
                        tip: "建议开启，调用时需通过 Bearer Token 或 x-api-key 验证身份",
                        wrapTip: true,
                        disabled: !srv.enabled,
                        tail: toggle({
                            checked: srv.requireAuth,
                            disabled: !srv.enabled,
                            onChange: requireAuth => {
                                void applyPatch({ server: { requireAuth } });
                            },
                        }),
                    }),
                    row({
                        title: "当前 API Key",
                        tip: "重新生成后旧 Key 立即失效，请同步更新已接入的客户端",
                        disabled: !srv.enabled || !srv.requireAuth,
                        tail: keyTail,
                    }),
                    actionBar,
                ]);

                const behaviorGroup = group("对话与解析", [
                    row({
                        title: "兼容任意模型名",
                        tip: "开启后，传入未定义的 model（如 gpt-4o）会自动路由到 xiaoq，方便第三方客户端直接使用",
                        wrapTip: true,
                        tail: toggle({
                            checked: bhv.allowAnyModelName,
                            onChange: allowAnyModelName => {
                                void applyPatch({ behavior: { allowAnyModelName } });
                            },
                        }),
                    }),
                    row({
                        title: "联网引用格式",
                        tip: "小Q联网搜索时附带的引用来源，可转为标准 Markdown 链接或直接隐藏",
                        wrapTip: true,
                        tail: select<CitationMode>({
                            value: bhv.citationMode,
                            options: [
                                { value: "markdown", label: "Markdown 链接" },
                                { value: "strip", label: "隐藏引用" },
                            ],
                            onChange: citationMode => {
                                void applyPatch({ behavior: { citationMode } });
                            },
                        }),
                    }),
                    row({
                        title: "输出思考过程",
                        tip: "当小Q返回思考过程时，通过 reasoning_content 字段透传给客户端",
                        wrapTip: true,
                        tail: toggle({
                            checked: bhv.includeReasoning,
                            onChange: includeReasoning => {
                                void applyPatch({ behavior: { includeReasoning } });
                            },
                        }),
                    }),
                    row({
                        title: "自动清理临时会话",
                        tip: "每次请求使用独立临时会话并在结束后自动清理，不留痕、不打扰主对话",
                        wrapTip: true,
                        tail: toggle({
                            checked: bhv.autoCleanupTempSession,
                            onChange: autoCleanupTempSession => {
                                void applyPatch({ behavior: { autoCleanupTempSession } });
                            },
                        }),
                    }),
                    row({
                        title: "最大并发数",
                        tip: "同时处理的最大请求数（1–8），超出时自动排队等待",
                        tail: numberInput({
                            value: bhv.maxConcurrent,
                            min: 1,
                            max: 8,
                            step: 1,
                            width: "84px",
                            onChange: maxConcurrent => {
                                if (maxConcurrent >= 1 && maxConcurrent <= 8 && maxConcurrent !== bhv.maxConcurrent) {
                                    void applyPatch({ behavior: { maxConcurrent } });
                                }
                            },
                        }),
                    }),
                    row({
                        title: "请求超时（秒）",
                        tip: "等待小Q完成回复的最长时间（15–600 秒）",
                        tail: numberInput({
                            value: bhv.timeoutSeconds,
                            min: 15,
                            max: 600,
                            step: 5,
                            width: "84px",
                            onChange: timeoutSeconds => {
                                if (timeoutSeconds >= 15 && timeoutSeconds <= 600 && timeoutSeconds !== bhv.timeoutSeconds) {
                                    void applyPatch({ behavior: { timeoutSeconds } });
                                }
                            },
                        }),
                    }),
                    row({
                        title: "会话空闲过期（分钟）",
                        tip: "xiaoq-session 模式下，超过此时长未使用的会话将自动回收清理",
                        tail: numberInput({
                            value: bhv.sessionTtlMinutes,
                            min: 5,
                            max: 180,
                            step: 5,
                            width: "84px",
                            onChange: sessionTtlMinutes => {
                                if (sessionTtlMinutes >= 5 && sessionTtlMinutes <= 180 && sessionTtlMinutes !== bhv.sessionTtlMinutes) {
                                    void applyPatch({ behavior: { sessionTtlMinutes } });
                                }
                            },
                        }),
                    }),
                ]);

                const clearSessionsBtn = document.createElement("button");
                clearSessionsBtn.type = "button";
                clearSessionsBtn.className = "clovernt-group__action";
                clearSessionsBtn.textContent = "清空全部";
                clearSessionsBtn.addEventListener("click", () => {
                    if (busy || disposed || sessions.length === 0)
                        return;
                    busy = true;
                    renderContent();
                    void xiaoqApi.clearSessions()
                        .then(list => {
                            if (!disposed) {
                                sessions = list;
                                ui.toast("已清空所有活跃会话", "info");
                            }
                        })
                        .catch(() => ui.toast("清空会话失败", "error"))
                        .finally(() => {
                            busy = false;
                            if (!disposed)
                                renderContent();
                        });
                });

                const sessionRows = sessions.length === 0
                    ? [
                            row({
                                title: "暂无活跃会话",
                                tip: `使用 model: "${XIAOQ_MODELS.SESSION}"（配合 X-Session-Id 或 user）后，复用中的会话会显示在这里`,
                                wrapTip: true,
                            }),
                        ]
                    : sessions.slice(0, 10).map(s =>
                        row({
                            title: [
                                s.key,
                                tag(`${s.turns} 轮`, "blue"),
                            ],
                            tip: `会话 ID: ${s.chatId} · 最近使用 ${formatClockTime(s.lastUsedAt)}`,
                            tail: createValueSpan(formatClockTime(s.createdAt)),
                        }),
                    );

                const sessionsGroup = group(`活跃会话（${sessions.length}）`, sessionRows, {
                    extra: clearSessionsBtn,
                });

                const auditActions = document.createElement("div");
                auditActions.style.cssText = "display:flex;align-items:center;gap:8px";
                const auditRefreshBtn = document.createElement("button");
                auditRefreshBtn.type = "button";
                auditRefreshBtn.className = "clovernt-group__action";
                auditRefreshBtn.textContent = "刷新";
                auditRefreshBtn.addEventListener("click", () => {
                    if (busy || disposed)
                        return;
                    void xiaoqApi.getAuditLogs().then(logs => {
                        if (!disposed) {
                            auditLogs = logs;
                            renderContent();
                        }
                    }).catch(() => {});
                });
                const auditClearBtn = document.createElement("button");
                auditClearBtn.type = "button";
                auditClearBtn.className = "clovernt-group__action";
                auditClearBtn.textContent = "清空";
                auditClearBtn.addEventListener("click", () => {
                    if (busy || disposed)
                        return;
                    void xiaoqApi.clearAuditLogs().then(logs => {
                        if (!disposed) {
                            auditLogs = logs;
                            renderContent();
                            ui.toast("已清空调用记录", "info");
                        }
                    }).catch(() => {});
                });
                auditActions.append(auditRefreshBtn, auditClearBtn);

                const auditRows = auditLogs.length === 0
                    ? [
                            row({
                                title: "暂无调用记录",
                                tip: "外部客户端调用对话接口后，这里会保留最近 50 条记录",
                            }),
                        ]
                    : auditLogs.slice(0, 15).map(entry =>
                        row({
                            title: [
                                entry.model,
                                tag(entry.stream ? "SSE" : "JSON", "grey"),
                                tag(entry.ok ? "成功" : "失败", entry.ok ? "ok" : "error"),
                            ],
                            tip: entry.ok
                                ? `${formatClockTime(entry.timestamp)} · ${entry.promptPreview}（${entry.outputChars} 字）`
                                : `${formatClockTime(entry.timestamp)} · ${entry.promptPreview} ｜ ${entry.error ?? "error"}`,
                            wrapTip: true,
                            tail: createValueSpan(`${entry.durationMs}ms`),
                        }),
                    );

                const auditGroup = group(`调用记录（${auditLogs.length}）`, auditRows, {
                    extra: auditActions,
                });

                const modelsGroup = group("可用模型与接口", [
                    row({
                        title: [XIAOQ_MODELS.STATELESS, tag("默认", "blue")],
                        tip: "单次无状态对话：每次开启独立临时会话，完整携带 messages 上下文，结束后自动清理",
                        wrapTip: true,
                    }),
                    row({
                        title: [XIAOQ_MODELS.SESSION, tag("多轮", "purple")],
                        tip: "原生多轮会话：按 X-Session-Id 或 user 复用小Q上下文记忆，后续仅发送新消息",
                        wrapTip: true,
                    }),
                    row({
                        title: "支持的接口",
                        tip: "GET /health · GET /v1/models · POST /v1/chat/completions（流式 SSE、stop、断连即时中止）· GET / DELETE /v1/sessions",
                        wrapTip: true,
                    }),
                ]);

                container.replaceChildren(
                    statusGroup,
                    serverGroup,
                    behaviorGroup,
                    sessionsGroup,
                    auditGroup,
                    modelsGroup,
                );
            };

            renderContent();

            void xiaoqApi.subscribeConfig(next => {
                if (disposed)
                    return;
                cfg = next;
                renderContent();
            }).then(unsub => {
                if (disposed) {
                    unsub();
                }
                else {
                    unsubConfig = unsub;
                }
            }).catch(() => {});

            return () => {
                disposed = true;
                unsubConfig?.();
                unsubConfig = null;
            };
        },
    });
}
