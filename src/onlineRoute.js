const DIR = "src/relay/runtime/";
const ACTIONS = ["left", "right", "forward", "look_left", "look_right", "look_up", "look_down", "wait"];
const SEARCH = {
    verified: "有搜索记录或来源", cached: "复用攻略", off: "仅看截图",
    unverified: "无搜索凭据，仅看截图", failed: "搜索失败，仅看截图"
};

export function questName(text) {
    return String(text || "").replace(/\d{1,4}\s*(?:m|rn|米)/gi, "")
        .replace(/高处|低处|上方|下方|[|\s]/g, "").slice(0, 100);
}

function read(path) {
    try {
        return file.IsFile(path) ? JSON.parse(file.ReadTextSync(path)) : null;
    } catch {
        return null;
    }
}

export function allowedAction(reply) {
    if (!ACTIONS.includes(reply.action) || !Number.isFinite(reply.confidence) ||
        reply.confidence < 0 || reply.confidence > 1) return null;
    return reply.confidence >= 0.65 ? reply.action : "wait";
}

export class OnlineRoute {
    constructor(pythonClient = null, config = null) {
        this.pythonClient = pythonClient;
        this.config = config;
        this.cooldown = 12000;
        this.nextCheck = 0;
        this.nextCall = 0;
        this.session = "";
        this.lastLive = null;
        this.lastLiveCheck = 0;
        this.liveMissingCount = 0;
        this.reset();
    }

    reset() {
        this.hold = false;
        this.askedQuest = "";
    }

    _usePythonLlm() {
        return !!(this.pythonClient && this.config && this.config.enablePythonLlm && this.pythonClient.llmConfigured);
    }

    _readLive(now, session) {
        const exists = file.IsFile(DIR + "live.json");
        if (exists) {
            this.liveMissingCount = 0;
            const info = read(DIR + "live.json");
            if (info && Number.isFinite(info.time)) {
                this.lastLive = info;
            }
        } else {
            this.liveMissingCount++;
            if (this.liveMissingCount >= 2) {
                this.lastLive = null;
            }
        }
        const info = this.lastLive;
        if (!info || Math.abs(now - info.time) >= 5000) return null;
        if (session && info.session !== session) return null;
        return info;
    }

    active(now, guardSession) {
        if (this._usePythonLlm()) {
            this.session = guardSession;
            return true;
        }
        if (this.config && this.config.usePythonService) {
            return false;
        }
        if (now >= this.nextCheck) {
            this.nextCheck = now + 1000;
            const info = this._readLive(now, guardSession);
            const alive = info && info.remaining > 0;
            const session = alive ? info.session : "";
            if (session !== this.session) {
                this.reset();
                this.session = session;
                this.nextCall = 0;
                log.info(session ? "联网辅助已连接" : "联网辅助已退出或额度用尽，恢复本地导航");
            }
            if (alive) this.cooldown = Math.max(5, Math.min(300, info.cooldown)) * 1000;
        }
        return !!this.session && this.session === guardSession;
    }

    reason(nav, now, lost, stuck) {
        if (!this.active(now, nav.guard.session) || now < this.nextCall) return "";
        if (stuck) return "卡住";
        if (this.hold) return "重新观察";
        if (nav.lastVerticalHint !== "flat") return "高低差";
        const name = questName(nav.lastQuestText);
        if (lost && name.length >= 2 && now - nav.lastFoundMarkerTs > 2500) return "目标消失";
        // 深度寻路正常工作时不为首次识别或任务文字波动反复停步。
        if (this._usePythonLlm() && this.config.enableDepthAvoid) return "";
        if (!lost && !name && !this.askedQuest) return "识别目标";
        return name.length >= 2 && this.askedQuest !== name ? "新任务" : "";
    }

    async guide(nav, reason) {
        const { vision, movement } = nav;
        movement.releaseAll();
        this.hold = false;
        this.nextCall = Date.now() + this.cooldown;
        // 停稳后取图，避免把冲刺或自动转向之前的画面交给模型。
        if (!await nav.guard.wait(240)) return;
        if (this._usePythonLlm()) {
            const routeFile = this.pythonClient.nextRouteName();
            const relPath = "python_service/runtime/" + routeFile;
            const frame = captureGameRegion();
            let state;
            try {
                const ui = vision.detectPlayableUi(frame);
                if (!ui || ui.mode !== nav.lastUiMode) return;
                const tracker = vision.readQuestTracker(frame, ui);
                const marker = nav.lastWorldMarker || vision.findWorldQuestMarker(frame);
                if (!marker && !tracker.text) return;
                const distance = marker?.distance ?? tracker.distance;
                if (distance !== null && distance <= nav.config.arriveDistance &&
                    (tracker.verticalHint === "flat" || vision.detectInteractPrompt(frame).found)) return;
                state = {
                    image_path: routeFile,
                    reason,
                    quest: questName(tracker.text),
                    scene: ui.mode,
                    height: tracker.verticalHint,
                    distance,
                    marker: marker ? [marker.cx / frame.Width, marker.cy / frame.Height] : null
                };
                vision.resetMotionBaseline();
                vision.computeFrameMotion(frame);
                if (!vision.saveRouteView(frame, relPath)) return;
            } finally {
                frame.Dispose();
            }
            this.askedQuest = state.quest || "(无文字)";
            log.info("Python LLM 辅助正在判断路线（{reason}），已停步", reason);
            const started = Date.now();
            const session = nav.guard.session;
            const revision = nav.guard.revision;
            const expired = () => Date.now() - started > 45000 ||
                (nav.config.maxMinutes > 0 && Date.now() - nav.startTs > nav.config.maxMinutes * 60000);
            let reply, finished = false;
            // 等待模型时独立刷新前台保护，保留原来的心跳超时和接管规则。
            this.pythonClient.advise(state).then(value => {
                reply = value;
                finished = true;
            }, () => { finished = true; });
            while (!finished) {
                if (expired() || !await nav.guard.wait(150)) return;
            }
            await nav.guard.refreshAsync(true);
            this.nextCall = Date.now() + this.cooldown;
            if (expired() || nav.guard.paused() || session !== nav.guard.session ||
                revision !== nav.guard.revision) return;
            if (!reply || !reply.ok) {
                log.warn("Python LLM 建议不可用，恢复本地/A* 导航（{status}）", reply?.error || "unknown");
                return;
            }
            const action = allowedAction(reply);
            if (!action) return;
            const current = captureGameRegion();
            try {
                const ui = vision.detectPlayableUi(current);
                if (!ui || ui.mode !== state.scene) return;
                const tracker = vision.readQuestTracker(current, ui);
                if (questName(tracker.text) !== state.quest || tracker.verticalHint !== state.height ||
                    (tracker.distance !== null && state.distance !== null && Math.abs(tracker.distance - state.distance) > 3) ||
                    vision.computeFrameMotion(current) > 0.35) {
                    log.info("等待期间画面或任务已变化，丢弃旧建议");
                    return;
                }
            } finally {
                current.Dispose();
            }
            if (expired() || !await nav.guard.wait(1)) return;
            log.info("Python LLM：{source}，下一步 {action}", SEARCH[reply.search] || "仅看截图", action);
            try {
                if (action === "wait") {
                    this.hold = true;
                    this.nextCall = Math.max(this.nextCall, Date.now() + 2000);
                } else if (action === "look_left" || action === "look_right") {
                    movement.turnHorizontal(action === "look_left" ? -220 : 220);
                } else if (action === "look_up" || action === "look_down") {
                    movement.turnVertical(action === "look_up" ? -90 : 90);
                } else {
                    const key = { left: "A", right: "D", forward: "W" }[action];
                    movement.setKey(key, true);
                    await nav.guard.wait(action === "forward" ? 360 : 680);
                }
            } finally {
                movement.releaseAll();
                vision.resetMotionBaseline();
                nav.lastDistanceCheckTs = nav.lastFrameCheckTs = Date.now();
                nav.lastOcrTs = 0;
                nav.lastKnownDistance = nav.lastDistanceCheckVal = nav.pendingDistDrop = null;
            }
            return;
        }
        const time = Date.now();
        const id = time + "-" + Math.floor(Math.random() * 1e9);
        const base = DIR + id;
        const session = this.session;
        const expired = () => Date.now() - time > 35000 || nav.guard.paused() ||
            (nav.config.maxMinutes > 0 && Date.now() - nav.startTs >= nav.config.maxMinutes * 60000);
        try {
            const frame = captureGameRegion();
            let state;
            try {
                const ui = vision.detectPlayableUi(frame);
                if (!ui || ui.mode !== nav.lastUiMode) return;
                const tracker = vision.readQuestTracker(frame, ui);
                const marker = vision.findWorldQuestMarker(frame);
                if (!marker && !tracker.text) return;
                const distance = marker?.distance ?? tracker.distance;
                if (distance !== null && distance <= nav.config.arriveDistance &&
                    (tracker.verticalHint === "flat" || vision.detectInteractPrompt(frame).found)) return;
                state = {
                    reason, quest: questName(tracker.text),
                    scene: ui.mode, height: tracker.verticalHint, distance,
                    marker: marker ? [marker.cx / frame.Width, marker.cy / frame.Height] : null
                };
                vision.resetMotionBaseline();
                vision.computeFrameMotion(frame);
                if (expired() || !vision.saveRouteView(frame, base + ".jpg")) return;
            } finally {
                frame.Dispose();
            }

            if (expired() || !file.WriteTextSync(base + ".json", JSON.stringify({ id, session, time, state }))) return;
            this.askedQuest = state.quest || "(无文字)";
            log.info("联网辅助正在判断路线（{reason}），已停步", reason);
            let reply;
            this.lastLiveCheck = Date.now();
            while (!expired()) {
                if (!await nav.guard.wait(150)) return;
                reply = read(base + ".reply.json");
                if (reply) break;
                const checkNow = Date.now();
                if (checkNow - this.lastLiveCheck >= 1000) {
                    this.lastLiveCheck = checkNow;
                    if (!this._readLive(checkNow, session)) break;
                }
            }
            if (expired() || !reply || reply.id !== id || reply.session !== session) {
                log.info("联网判断取消或超时，丢弃本次结果");
                return;
            }
            const action = allowedAction(reply);
            if (!action) {
                log.warn("联网建议不可用，恢复本地导航（{status}）", reply.error || "格式错误");
                return;
            }
            const current = captureGameRegion();
            try {
                const ui = vision.detectPlayableUi(current);
                if (!ui || ui.mode !== state.scene) return;
                const tracker = vision.readQuestTracker(current, ui);
                const name = questName(tracker.text);
                if (state.quest !== name || tracker.verticalHint !== state.height ||
                    (tracker.distance !== null && state.distance !== null && Math.abs(tracker.distance - state.distance) > 3) ||
                    vision.computeFrameMotion(current) > 0.35) {
                    log.info("画面或任务已改变，丢弃旧路线");
                    return;
                }
            } finally {
                current.Dispose();
            }
            if (expired()) return;
            log.info("联网辅助：{source}，下一步 {action}", SEARCH[reply.search] || "仅看截图", action);
            if (action === "wait") {
                this.hold = true;
                this.nextCall = Math.max(this.nextCall, Date.now() + 2000);
            } else if (action === "look_left" || action === "look_right") {
                movement.turnHorizontal(action === "look_left" ? -220 : 220);
            } else if (action === "look_up" || action === "look_down") {
                movement.turnVertical(action === "look_up" ? -90 : 90);
            } else {
                const key = { left: "A", right: "D", forward: "W" }[action];
                movement.setKey(key, true);
                await nav.guard.wait(action === "forward" ? 360 : 680);
            }
        } catch {
            log.warn("联网辅助暂不可用，恢复本地导航");
        } finally {
            movement.releaseAll();
            for (const suffix of [".json", ".jpg", ".reply.json"]) {
                const path = base + suffix;
                if (file.IsFile(path)) file.DeletePathSync(path);
            }
            vision.resetMotionBaseline();
            nav.lastDistanceCheckTs = nav.lastFrameCheckTs = Date.now();
            nav.lastOcrTs = 0;
            nav.lastKnownDistance = nav.lastDistanceCheckVal = nav.pendingDistDrop = null;
        }
    }
}
