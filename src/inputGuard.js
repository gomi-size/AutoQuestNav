const CONTROL_FILE = "src/relay/runtime/control.json";

// 每轮导航只接受同一段连续前台操作期间产生的动作。
// Python 模式下直接通过 HTTP /guard/status 读取内存状态（零 Windows 文件锁冲突）；
// 兼容旧版 Node 模式时继续读取 control.json。
export class InputGuard {
    constructor(config, pythonClient = null) {
        this.config = config;
        this.pythonClient = pythonClient;
        this.useHttp = !!(config.usePythonService && pythonClient);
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
        this.httpPending = false;
        this.lastHttpOkAt = -Infinity;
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

    _applyState(state, now) {
        if (!state || !state.session || !Number.isInteger(state.revision)) {
            return this.stop(
                this.useHttp
                    ? "未连接 Python 寻路服务，请先运行 python_service\\start.ps1 并开启「JS HTTP 权限」"
                    : "未连接鼠标保护，请运行新版转接程序或 node .\\relay\\bridge.mjs --guard"
            );
        }
        if (this.useHttp) {
            if (!Number.isFinite(state.age_ms) || state.age_ms > 2000 || now - this.lastHttpOkAt > 1500) {
                return this.stop("Python 前台保护心跳超时");
            }
        } else if (Math.abs(now - state.time) > 1200) {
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

    async refreshAsync(force = false) {
        if (!this.useHttp || this.manual) {
            return;
        }
        const now = Date.now();
        if ((!force && now - this.lastReadAt < 140) || this.httpPending) {
            return;
        }
        this.httpPending = true;
        this.lastReadAt = now;
        try {
            const res = await this.pythonClient.getGuardStatus();
            if (res.ok && res.data) {
                this.lastState = res.data;
                this.lastHttpOkAt = Date.now();
                this.missingCount = 0;
            } else if (res.error === "permission") {
                this.lastState = null;
            } else {
                this.missingCount++;
                if (this.missingCount >= 3) {
                    this.lastState = null;
                }
            }
        } finally {
            this.httpPending = false;
        }
    }

    check() {
        if (this.manual) return true;
        const now = Date.now();
        if (this.useHttp) {
            return this._applyState(this.lastState, now);
        }

        // 旧版 Node 文件模式（保留兼容）
        if (this.lastState && now - this.lastReadAt < 120) {
            if (Math.abs(now - this.lastState.time) <= 1200) {
                const st = this.lastState.state;
                if (st === "away") return this.stop("游戏不在前台");
                if (st === "mouse") return this.stop("等待鼠标静止 3 秒");
                if (st !== "ready") return this.stop("鼠标保护不可用");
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
        return this._applyState(this.lastState, now);
    }

    async beginFrame() {
        if (this.useHttp) {
            await this.refreshAsync();
        }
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
            if (this.useHttp) {
                await this.refreshAsync();
            }
            if (this.paused()) return false;
            await sleep(Math.min(40, left));
        }
        if (this.useHttp) {
            await this.refreshAsync();
        }
        return !this.paused();
    }

    dispose() {
        try { this.hook?.Dispose(); }
        finally { this.stop(""); }
    }
}
