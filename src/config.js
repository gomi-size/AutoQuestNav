import { selectQuestStyles } from "./questStyles.js";

function parseNumber(val, fallback, min, max) {
    const n = Number(val);
    if (!Number.isFinite(n)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, n));
}

function parseBool(val, fallback) {
    if (typeof val === "boolean") {
        return val;
    }
    if (typeof val === "string") {
        if (val.toLowerCase() === "true") return true;
        if (val.toLowerCase() === "false") return false;
    }
    return fallback;
}

export function loadConfig() {
    const s = typeof settings !== "undefined" && settings ? settings : {};
    const runMode = String(s.runMode || "连续跟任务（过完对话继续找下个任务点）");
    const colorMode = String(s.trackQuestColor || "全部任务(黄+蓝+紫+严格红/绿)");
    const navBackend = String(s.navBackend || "Python AI 寻路（推荐，深度避障+A*）");
    const rawUrl = String(s.pythonServiceUrl || "http://127.0.0.1:8765").trim().replace(/\/+$/, "");

    return {
        usePythonService: navBackend.indexOf("Python") !== -1,
        pythonServiceUrl: rawUrl || "http://127.0.0.1:8765",
        enableDepthAvoid: parseBool(s.enableDepthAvoid, true),
        enablePythonLlm: parseBool(s.enablePythonLlm, true),
        enablePythonDebug: parseBool(s.enablePythonDebug, false),
        continuousMode: runMode.indexOf("单次") === -1,
        enabledStyleIds: selectQuestStyles(colorMode),
        colorModeLabel: colorMode,
        enableAutoSkip: parseBool(s.enableAutoSkip, true),
        enableAutoPick: parseBool(s.enableAutoPick, false),
        autoInteract: parseBool(s.autoInteract, true),
        enableSprint: parseBool(s.enableSprint, true),
        autoPressV: parseBool(s.autoPressV, true),
        drawDebug: parseBool(s.drawDebug, true),
        arriveDistance: parseNumber(s.arriveDistance, 1, 0, 15),
        yawGain: parseNumber(s.yawGain, 0.42, 0.1, 1.5),
        maxYawStep: Math.round(parseNumber(s.maxYawStep, 260, 60, 600)),
        pauseKey: String(s.pauseKey !== undefined && s.pauseKey !== null ? s.pauseKey : "F10").trim().toUpperCase(),
        maxMinutes: parseNumber(s.maxMinutes, 30, 0, 240),

        // 内部时序与阈值
        loopIntervalMs: 110,
        ocrIntervalFarMs: 750,
        ocrIntervalMidMs: 420,
        ocrIntervalNearMs: 220,
        ocrIntervalFinalMs: 150,
        sprintMinDistance: 14,
        fineStepDistance: 5,
        promptEarlyArriveDistance: 2.2,
        vanishArriveDistance: 3,
        vInitialCooldownMs: 3500,
        vPeriodicMs: 14000,
        sprintCooldownMs: 1600,
        stuckDistanceCheckMs: 3200,
        stuckFrameCheckMs: 2200,
        maxStuckRecoveries: 8,
        maxScanSteps: 10,
        yawDeadzoneRatio: 0.024,
        moveAlignRatio: 0.22,
        sprintAlignRatio: 0.14
    };
}
