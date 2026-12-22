import { InputGuard } from "./src/inputGuard.js";
import { loadConfig } from "./src/config.js";
import { QuestVision } from "./src/vision.js";
import { MovementController } from "./src/movement.js";
import { QuestNavigator } from "./src/navigator.js";

(async function () {
    const config = loadConfig();
    const vision = new QuestVision(config);
    const guard = new InputGuard(config);
    const movement = new MovementController(config, guard);

    try {
        guard.start(() => movement.releaseAll());
        const nav = new QuestNavigator(config, vision, movement, guard);
        await nav.run();
    } catch (e) {
        log.error("自动寻路脚本异常中止: {err}", String(e && e.message ? e.message : e));
    } finally {
        movement.releaseAll();
        try {
            guard.dispose();
        } catch (err) {
            log.warn("释放接管保护失败: {err}", String(err));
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
