import { loadConfig } from "./src/config.js";
import { QuestVision } from "./src/vision.js";
import { MovementController } from "./src/movement.js";
import { QuestNavigator } from "./src/navigator.js";

(async function () {
    const config = loadConfig();
    const vision = new QuestVision(config);
    const movement = new MovementController(config);
    let hook = null;
    let paused = false;

    try {
        // 挂载实时触发器：沿用用户全局自动剧情配置（含等语音、后台运行、自动交付）
        dispatcher.clearAllTriggers();
        if (config.enableAutoSkip) {
            dispatcher.addTrigger(new RealtimeTimer("AutoSkip"));
            log.info("已联动启用「自动剧情」（使用全局自动剧情配置）");
        }
        if (config.enableAutoPick) {
            dispatcher.addTrigger(new RealtimeTimer("AutoPick"));
            log.info("已联动启用「自动拾取」");
        }

        // 注册暂停/恢复快捷键
        if (config.pauseKey) {
            try {
                hook = new KeyMouseHook();
                hook.OnKeyDown((keyCode) => {
                    try {
                        const pressed = String(keyCode || "").toUpperCase();
                        if (pressed === config.pauseKey) {
                            paused = !paused;
                            if (paused) {
                                movement.releaseAll();
                                log.info("⏸ 已暂停自动寻路（再按 {key} 恢复）", config.pauseKey);
                            } else {
                                log.info("▶ 已恢复自动寻路");
                            }
                        }
                    } catch (err) {
                        log.debug("暂停热键回调异常: {err}", String(err));
                    }
                }, true);
                log.info("暂停/恢复快捷键已绑定：{key}", config.pauseKey);
            } catch (e) {
                log.warn("绑定暂停快捷键失败（可忽略，仍可用 BetterGI 全局停止热键）: {err}", String(e));
            }
        }

        // 不强行按 ESC 退回主界面（以免干扰正在播放的对话/过场），直接进入状态机检测
        const nav = new QuestNavigator(config, vision, movement, () => paused);
        await nav.run();
    } catch (e) {
        log.error("自动寻路脚本异常中止: {err}", String(e && e.message ? e.message : e));
    } finally {
        movement.releaseAll();
        if (hook) {
            try {
                hook.Dispose();
            } catch {
                // 忽略
            }
        }
        try {
            const region = captureGameRegion();
            try {
                vision.clearOverlay(region);
            } finally {
                region.Dispose();
            }
        } catch {
            // 忽略
        }
        vision.dispose();
        log.info("自动寻路脚本已结束，已释放所有按键");
    }
})();
