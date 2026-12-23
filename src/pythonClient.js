/**
 * BetterGI <-> Python 本地 HTTP 服务客户端（默认 http://127.0.0.1:8765）。
 * 注意：BetterGI Http.cs 会记录 body 到 Debug 日志，因此截图采用双缓冲本机文件传递，
 * 请求体仅包含轻量 JSON（约 300 字节），零 base64 膨胀与文件锁冲突。
 */
const HEADERS_JSON = JSON.stringify({ "Content-Type": "application/json" });

export class PythonNavClient {
    constructor(config) {
        this.baseUrl = config.pythonServiceUrl;
        this.config = config;
        this.frameIndex = 0;
        this.routeIndex = 0;
        this.permissionErrorLogged = false;
        this.offlineWarned = false;
        this.llmConfigured = false;
    }

    _handleHttpError(err) {
        const msg = String(err && err.message ? err.message : err);
        if (msg.indexOf("JS HTTP权限") !== -1 || msg.indexOf("http_allowed_urls") !== -1 || msg.indexOf("不允许") !== -1) {
            if (!this.permissionErrorLogged) {
                this.permissionErrorLogged = true;
                log.error("HTTP 权限未开启：{err}。请在 BetterGI 调度器 → 通用设置开启「JS HTTP 权限」，并确认 manifest.json 含 http://127.0.0.1:8765/*", msg);
            }
            return { ok: false, error: "permission", message: msg };
        }
        return { ok: false, error: "network", message: msg };
    }

    async health() {
        try {
            const resp = await http.request("GET", `${this.baseUrl}/health`, null, HEADERS_JSON);
            if (!resp || resp.status_code !== 200) {
                return { ok: false, error: `HTTP ${resp ? resp.status_code : 0}` };
            }
            const data = JSON.parse(resp.body);
            this.llmConfigured = !!data.llm_configured;
            this.offlineWarned = false;
            return data;
        } catch (err) {
            return this._handleHttpError(err);
        }
    }

    async getGuardStatus() {
        try {
            const resp = await http.request("GET", `${this.baseUrl}/guard/status`, null, HEADERS_JSON);
            if (!resp || resp.status_code !== 200) {
                return { ok: false, error: `HTTP ${resp ? resp.status_code : 0}` };
            }
            return { ok: true, data: JSON.parse(resp.body) };
        } catch (err) {
            return this._handleHttpError(err);
        }
    }

    nextFrameName() {
        this.frameIndex = (this.frameIndex + 1) % 2;
        return this.frameIndex === 0 ? "frame_a.jpg" : "frame_b.jpg";
    }

    nextRouteName() {
        this.routeIndex = (this.routeIndex + 1) % 2;
        return this.routeIndex === 0 ? "route_a.jpg" : "route_b.jpg";
    }

    async navigate(payload) {
        try {
            const resp = await http.request(
                "POST",
                `${this.baseUrl}/navigate`,
                JSON.stringify(payload),
                HEADERS_JSON
            );
            if (!resp || resp.status_code !== 200) {
                return { ok: false, reason: `HTTP ${resp ? resp.status_code : 0}` };
            }
            this.offlineWarned = false;
            return JSON.parse(resp.body);
        } catch (err) {
            const res = this._handleHttpError(err);
            if (res.error === "network" && !this.offlineWarned) {
                this.offlineWarned = true;
                log.warn("无法连接 Python 寻路服务（{url}），请确认已运行 python_service/start.ps1", this.baseUrl);
            }
            return { ok: false, reason: res.error };
        }
    }

    async advise(payload) {
        try {
            const resp = await http.request(
                "POST",
                `${this.baseUrl}/advise`,
                JSON.stringify(payload),
                HEADERS_JSON
            );
            if (!resp || resp.status_code !== 200) {
                return { ok: false, error: `HTTP ${resp ? resp.status_code : 0}` };
            }
            return JSON.parse(resp.body);
        } catch (err) {
            const res = this._handleHttpError(err);
            return { ok: false, error: res.error };
        }
    }
}
