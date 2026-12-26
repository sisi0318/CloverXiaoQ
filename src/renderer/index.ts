import { registerXiaoQSettingsPage } from "./settings-page";

export function initRenderer(): () => void {
    return registerXiaoQSettingsPage();
}
