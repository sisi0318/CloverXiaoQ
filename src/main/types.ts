import type { CloverContext } from "@clovernt/sdk";
import type { ConfigStore } from "./config-store";

export interface SelfAccountState {
    uin: string;
    uid: string;
    nickname: string;
}

export interface PluginEnv {
    ctx: CloverContext;
    config: ConfigStore;
    getSelf: () => SelfAccountState;
    refreshSelf: () => Promise<SelfAccountState>;
}
