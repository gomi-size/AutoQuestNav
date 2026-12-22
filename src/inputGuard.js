const CONTROL_FILE = "src/relay/runtime/control.json";

// 每轮导航只接受同一段连续前台操作期间产生的动作。
// 两次暂停键、切出再切回等情况也会使旧动作失效。
export class InputGuard {
    constructor(config) {
        this.config = config;
        this.manual = false;
        this.pressed = false;
        this.lastToggle = -Infinity;
        this.interrupted = true;
        this.running = false;
        this.reason = "";
        this.session = "";
        this.revision = -1;
        this.lastState = null;
        this.lastReadAt = -Infinity;
        this.missingCount = 0;
    }

    start(release) {
        this.release = release;
        dispatcher.clearAllTriggers();
        const key = this.config.pauseKey;
        if (!key) return;
        this.hook = new KeyMouseHook();
        this.hook.OnKeyUp(code => {
            if (String(code).toUpperCase() === key) this.pressed = false;
        }, true);
        this.hook.OnKeyDown(code => {
            if (String(code).toUpperCase() !== key || this.pressed) return;
            this.pressed = true;
            const now = Date.now();
            // 始终允许紧急暂停，只对过快的恢复操作做防抖。
            if (this.manual && now - this.lastToggle < 250) return;
            this.lastToggle = now;
            this.manual = !this.manual;
            if (this.manual) this.stop("手动暂停，再按 " + key + " 恢复");
            else log.info("已解除手动暂停，等待前台和鼠标空闲");
        }, true);
        log.info("暂停/恢复快捷键已绑定：{key}", key);
    }

    stop(reason) {
        this.interrupted = true;
        this.release();
        if (this.running) {
            this.running = false;
            dispatcher.clearAllTriggers();
        }
        if (reason && reason !== this.reason) log.info("寻路已暂停，{reason}", reason);
        this.reason = reason;
        return true;
    }

    check() {
        if (this.manual) return true;
        const now = Date.now();
        // 降低读取频率，减少与 bridge.mjs 写入时的 Windows 文件锁冲突
        if (this.lastState && now - this.lastReadAt < 120) {
            const cached = this.lastState;
            if (Math.abs(now - cached.time) <= 1200) {
                if (cached.state === "away") return this.stop("游戏不在前台");
                if (cached.state === "mouse") return this.stop("等待鼠标静止 3 秒");
                if (cached.state !== "ready") return this.stop("鼠标保护不可用");
                return false;
            }
        }
        this.lastReadAt = now;
        try {
            if (file.IsFile(CONTROL_FILE)) {
                this.missingCount = 0;
                const text = file.ReadTextSync(CONTROL_FILE);
                if (text) {
                    const parsed = JSON.parse(text);
                    if (parsed && Number.isFinite(parsed.time) && parsed.session && Number.isInteger(parsed.revision)) {
                        this.lastState = parsed;
                    }
                }
            } else {
                this.missingCount++;
                if (this.missingCount >= 2) {
                    this.lastState = null;
                }
            }
        } catch {
            // 瞬时文件占用或半写入时保留上一次有效状态，仍受 1200ms 时效上限约束
        }
        const state = this.lastState;
        if (!state || Math.abs(now - state.time) > 1200 ||
            !state.session || !Number.isInteger(state.revision)) {
            return this.stop("未连接鼠标保护，请运行新版转接程序或 node .\\relay\\bridge.mjs --guard");
        }
        const changed = this.session !== state.session || this.revision !== state.revision;
        this.session = state.session;
        this.revision = state.revision;
        if (state.state === "away") return this.stop("游戏不在前台");
        if (state.state === "mouse") return this.stop("等待鼠标静止 3 秒");
        if (state.state !== "ready") return this.stop("鼠标保护不可用");
        if (changed && this.running) return this.stop("操作环境已变更，重新识别");
        return false;
    }

    beginFrame() {
        if (this.check()) return false;
        if (!this.running) {
            this.running = true;
            this.reason = "";
            if (this.config.enableAutoSkip) dispatcher.addTrigger(new RealtimeTimer("AutoSkip"));
            if (this.config.enableAutoPick) dispatcher.addTrigger(new RealtimeTimer("AutoPick"));
            log.info("寻路已恢复，重新识别当前画面");
        }
        this.interrupted = false;
        return true;
    }

    paused() {
        return this.interrupted || this.check();
    }

    async wait(ms) {
        for (let left = ms; left > 0; left -= 40) {
            if (this.paused()) return false;
            await sleep(Math.min(40, left));
        }
        return !this.paused();
    }

    dispose() {
        try { this.hook?.Dispose(); }
        finally { this.stop(""); }
    }
}
