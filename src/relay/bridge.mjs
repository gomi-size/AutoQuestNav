import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createAdvisor, validateConfig } from "./provider.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const local = root + "config.local.json";
const dir = root + "runtime/";
const live = dir + "live.json";

function loadConfig() {
    if (!fs.existsSync(local)) {
        fs.copyFileSync(root + "config.example.json", local, fs.constants.COPYFILE_EXCL);
        throw Error("已生成本机配置，请填写 " + local);
    }
    let config;
    try { config = JSON.parse(fs.readFileSync(local, "utf8").replace(/^\uFEFF/, "")); }
    catch { throw Error("请检查本机配置 JSON 格式"); }
    return validateConfig(config);
}

function publish(path, data) {
    const tmp = path + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data));
    for (let i = 0; i < 4; i++) {
        try {
            fs.renameSync(tmp, path);
            return true;
        } catch (e) {
            if (e.code !== "EPERM" && e.code !== "EBUSY" && e.code !== "EACCES") throw e;
        }
    }
    try { fs.unlinkSync(tmp); } catch {}
    return false;
}

function startGuard(session) {
    const path = dir + "control.json";
    if (fs.existsSync(path) && Date.now() - fs.statSync(path).mtimeMs < 1200) {
        throw Error("已有接管保护在运行，请先退出原转接程序");
    }
    const monitor = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -Path './GameFocus.cs' -ReferencedAssemblies System.Windows.Forms,System; [GameFocus]::Run()"
    ], { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
    let last = "";
    let revision = 0;
    let lastWrite = 0;
    createInterface({ input: monitor.stdout }).on("line", state => {
        if (!["mouse", "away", "ready", "error"].includes(state)) return;
        const changed = state !== last;
        if (changed) {
            revision++;
            last = state;
            console.log({ mouse: "等待鼠标静止 3 秒", away: "等待原神回到前台",
                ready: "前台接管保护就绪", error: "无法监听鼠标，已暂停" }[state]);
        }
        const now = Date.now();
        // 状态变化立即落盘；无变化时降频为约 450ms 刷新一次，减少 Windows 文件锁冲突
        if (!changed && now - lastWrite < 450) return;
        try {
            if (publish(path, { session, state, revision, time: now })) lastWrite = now;
        } catch (e) { if (e.code !== "EPERM" && e.code !== "EBUSY" && e.code !== "EACCES") throw e; }
    });
    monitor.on("error", () => { console.error("无法启动 Windows 鼠标保护"); process.exit(1); });
    monitor.on("exit", () => { console.error("鼠标保护已退出，自动寻路暂停"); process.exit(1); });
    process.on("exit", () => {
        monitor.stdin.end();
        try {
            if (JSON.parse(fs.readFileSync(path, "utf8")).session === session) fs.unlinkSync(path);
        } catch {}
    });
    process.on("SIGINT", () => process.exit(0));
}

function start(config) {
    const session = randomUUID();
    fs.mkdirSync(dir, { recursive: true });
    if (config && fs.existsSync(live) && Date.now() - fs.statSync(live).mtimeMs < 3500) {
        throw Error("已有转接进程在运行，或请等 4 秒后重试");
    }
    startGuard(session);
    if (!config) {
        console.log("只运行前台和鼠标接管保护，未启用联网。按 Ctrl+C 退出。");
        return;
    }
    const advise = createAdvisor(config);
    let count = 0;
    let lastCall = 0;
    let busy = false;
    const heartbeat = () => {
        try {
            publish(live, {
                session, time: Date.now(), cooldown: config.cooldownSeconds, remaining: config.maxDecisions - count
            });
        } catch (e) {
            if (e.code !== "EPERM" && e.code !== "EBUSY" && e.code !== "EACCES") throw e;
        }
    };
    heartbeat();
    setInterval(heartbeat, 1500);
    process.on("exit", () => {
        try {
            if (JSON.parse(fs.readFileSync(live, "utf8")).session === session) fs.unlinkSync(live);
        } catch {}
    });
    console.log("联网辅助已启动，游戏运行时将向 " + new URL(config.baseUrl).host +
        " 发送任务文字和裁剪截图，每次启动最多 " + config.maxDecisions + " 次判断。按 Ctrl+C 关闭。");

    async function handle(id) {
        const base = dir + id;
        const requestFile = base + ".json";
        const picture = base + ".jpg";
        const controller = new AbortController();
        let missingTicks = 0;
        const cancel = setInterval(() => {
            if (!fs.existsSync(requestFile)) {
                missingTicks++;
                if (missingTicks >= 2) controller.abort();
            } else {
                missingTicks = 0;
            }
        }, 150);
        let reply;
        try {
            const req = JSON.parse(fs.readFileSync(requestFile, "utf8"));
            const now = Date.now();
            if (req.session !== session || now - req.time > 3000 || req.time > now + 500 ||
                !Number.isSafeInteger(req.time) || !req.state || typeof req.state.quest !== "string" ||
                !id.startsWith(req.time + "-")) return;
            if (count >= config.maxDecisions || now - lastCall < config.cooldownSeconds * 1000) {
                reply = { error: "limit" };
                return;
            }
            const info = fs.lstatSync(picture);
            if (!info.isFile() || info.size > 1200000) throw Error("图片无效");
            const jpeg = fs.readFileSync(picture);
            if (jpeg[0] !== 255 || jpeg[1] !== 216) throw Error("截图格式错误");
            fs.unlinkSync(picture);
            lastCall = now;
            count++;
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(32000)]);
            reply = await advise(req.state, jpeg, signal);
            console.log("第 %d 次判断，搜索状态 %s", count, reply.search);
        } catch (e) {
            const status = /^HTTP \d{3}$/.test(e.message) ? e.message : e.name;
            console.warn("判断未完成", status);
            reply = { error: status };
        } finally {
            clearInterval(cancel);
            if (reply && fs.existsSync(requestFile)) publish(base + ".reply.json", { ...reply, id, session });
        }
    }

    setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            for (const name of fs.readdirSync(dir)) {
                const match = /^(\d{13}-\d{1,9})(\.reply\.json|\.json|\.jpg)(\.tmp)?$/.exec(name);
                if (!match) continue;
                const age = Date.now() - Number(name.slice(0, 13));
                if (age > 60000) {
                    fs.rmSync(dir + name, { force: true });
                } else if (age < 3000 && name === match[1] + ".json" && !fs.existsSync(dir + match[1] + ".reply.json")) {
                    await handle(match[1]);
                }
            }
        } catch (e) {
            console.warn("本机交换文件暂不可用", e.code || e.name);
        } finally {
            busy = false;
        }
    }, 200);
}

try {
    const config = process.argv.includes("--guard") ? null : loadConfig();
    if (process.argv.includes("--check")) console.log("配置格式正常，未发送任何请求。");
    else start(config);
} catch (e) {
    console.error(e instanceof TypeError ? "配置地址或参数类型有误" : e.message);
    process.exitCode = 1;
}
