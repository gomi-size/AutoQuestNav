import { InputGuard } from "./src/inputGuard.js";
import { loadConfig } from "./src/config.js";
import { QuestVision } from "./src/vision.js";
import { MovementController } from "./src/movement.js";
import { QuestNavigator } from "./src/navigator.js";
import { PythonNavClient } from "./src/pythonClient.js";

(async function () {
    const config = loadConfig();
    const pythonClient = config.usePythonService ? new PythonNavClient(config) : null;
    const vision = new QuestVision(config);
    const guard = new InputGuard(config, pythonClient);
    const movement = new MovementController(config, guard);

    try {
        if (pythonClient) {
            const h = await pythonClient.health();
            if (h && h.ok) {
                log.info(
                    "已连接 Python 本地 AI 服务：Depth={d}({prov})，YOLO={y}，LLM={l}",
                    h.depth_loaded ? "已加载" : "未加载",
                    h.depth_provider || "none",
                    h.yolo_loaded ? "已加载" : "预留",
                    h.llm_configured ? "就绪" : "未配置"
                );
            } else {
                log.warn(
                    "暂未连上 Python 本地服务（{err}）。请先运行 python_service\\start.ps1，并在 BetterGI 调度器通用设置开启「JS HTTP 权限」。",
                    h ? (h.error || h.message || "unknown") : "unknown"
                );
            }
        }
        guard.start(() => movement.releaseAll());
        const nav = new QuestNavigator(config, vision, movement, guard, pythonClient);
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
