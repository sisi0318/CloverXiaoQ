import type { CloverContext } from "@clovernt/sdk";
import type { PluginStatus } from "../shared";
import type { PluginEnv, SelfAccountState } from "./types";

import {
    BRIDGE_RPC,
    normalizeNumericId,
    normalizeUid,
    PLUGIN_VERSION,
} from "../shared";
import { ConfigStore } from "./config-store";
import { XiaoQOpenAIServer } from "./openai-server";

export function initMain(ctx: CloverContext): void {
    const log = ctx.logger;
    const config = new ConfigStore(ctx);

    const selfState: SelfAccountState = {
        uin: "",
        uid: "",
        nickname: "",
    };

    const refreshSelf = async (): Promise<SelfAccountState> => {
        if (selfState.uin && selfState.uid) {
            return selfState;
        }
        try {
            const info = await ctx.nt.auth.getSelfInfo();
            if (info) {
                const uin = normalizeNumericId(info.uin);
                const uid = normalizeUid(info.uid);
                if (uin)
                    selfState.uin = uin;
                if (uid)
                    selfState.uid = uid;
                if (info.nickname)
                    selfState.nickname = info.nickname;
            }
        }
        catch (err) {
            log.debug(`Failed to query self info: ${String(err)}`);
        }
        return selfState;
    };

    const env: PluginEnv = {
        ctx,
        config,
        getSelf: () => selfState,
        refreshSelf,
    };

    ctx.bridge.handle(
        BRIDGE_RPC.GET_STATUS,
        async (): Promise<PluginStatus> => {
            if (!selfState.uin) {
                await refreshSelf();
            }
            return {
                name: ctx.name,
                pluginVersion: PLUGIN_VERSION,
                coreVersion: ctx.version,
                qqVersion: ctx.qqVersion,
                mode: ctx.env.mode,
                qqReady: ctx.nt.isReady(),
                selfUin: selfState.uin,
                selfUid: selfState.uid,
                selfNickname: selfState.nickname,
            };
        },
        { exposure: "renderer" },
    );

    ctx.onReady(async ev => {
        if (ev) {
            const uin = normalizeNumericId(ev.uin);
            const uid = normalizeUid(ev.uid);
            if (uin)
                selfState.uin = uin;
            if (uid)
                selfState.uid = uid;
            if (ev.nickname)
                selfState.nickname = ev.nickname;
        }
        if (!selfState.uin || !selfState.uid) {
            await refreshSelf();
        }
    });

    const openAiServer = new XiaoQOpenAIServer();
    try {
        openAiServer.init(env);
    }
    catch (err) {
        log.error(`Failed to initialize XiaoQOpenAIServer: ${String(err)}`);
    }

    const unsubConfig = config.onChange((next, prev) => {
        try {
            openAiServer.onConfigChange(next, prev);
        }
        catch (err) {
            log.error(`XiaoQOpenAIServer onConfigChange error: ${String(err)}`);
        }
    });

    ctx.onUnload(() => {
        unsubConfig();
        try {
            openAiServer.dispose();
        }
        catch (err) {
            log.error(`XiaoQOpenAIServer dispose error: ${String(err)}`);
        }
        log.info(`${ctx.name} unloaded`);
    });

    log.info(
        `${ctx.name} v${PLUGIN_VERSION} loaded (CloverCore ${ctx.version}, QQ ${ctx.qqVersion}, mode=${ctx.env.mode})`,
    );
}
