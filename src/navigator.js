/**
 * 主状态机（v1.2.0）：
 * - 支持大世界（派蒙图标）与秘境/剧情副本（左上角白色 [←] 退出图标）
 * - 非可移动界面（剧情对话/加载/菜单）：释放按键并等待回到游戏
 * - 自适应距离采样：靠近 12m 内加速 OCR，5m 内改碎步前进，距离 <= 1m 立即松键并按键盘 F
 * - 距离防抖：过滤单帧 OCR 误识（避免 54m 瞬跳到 4m 误停）
 */
import { OnlineRoute, questName } from "./onlineRoute.js";

export class QuestNavigator {
    constructor(config, vision, movement, guard, pythonClient = null) {
        this.config = config;
        this.vision = vision;
        this.movement = movement;
        this.guard = guard;
        this.pythonClient = pythonClient;
        this.online = new OnlineRoute(pythonClient, config);
        this.lastWorldMarker = null;
        this.lastMarkerNorm = null;
        this.lastObstacleLogTs = 0;

        this.startTs = Date.now();
        this.lastOcrTs = 0;
        this.lastVPressTs = 0;
        this.lastFoundMarkerTs = Date.now();
        this.lastDistanceCheckTs = Date.now();
        this.lastDistanceCheckVal = null;
        this.lastFrameCheckTs = Date.now();
        this.lastKnownDistance = null;
        this.pendingDistDrop = null;
        this.lastVerticalHint = "flat";
        this.lastQuestText = "";
        this.lastUiMode = null;
        this.lastMarkerStyleLog = "";

        this.stuckCount = 0;
        this.scanStepsDone = 0;
        this.arrivedCount = 0;
        this.arriveRetryCount = 0;
        this.firstLoop = true;
    }

    _getOcrIntervalMs() {
        const d = this.lastKnownDistance;
        if (d === null || d > 18) return this.config.ocrIntervalFarMs;
        if (d > 12) return this.config.ocrIntervalMidMs;
        if (d > 5) return this.config.ocrIntervalNearMs;
        return this.config.ocrIntervalFinalMs;
    }

    _updateDistance(val, source) {
        if (val === null || !Number.isFinite(val)) {
            return this.lastKnownDistance;
        }
        const prev = this.lastKnownDistance;

        // 3D 图标正下方的 xxm 标签置信度最高，直接采纳（仍防极端单帧噪声）
        if (source === "3d_marker") {
            if (prev !== null && prev >= 18 && val < prev - 18) {
                if (this.pendingDistDrop && Math.abs(this.pendingDistDrop.val - val) <= 4) {
                    this.pendingDistDrop = null;
                    this.lastKnownDistance = val;
                    return val;
                }
                this.pendingDistDrop = { val, ts: Date.now() };
                return prev;
            }
            this.pendingDistDrop = null;
            this.lastKnownDistance = val;
            return val;
        }

        // 左侧任务栏 OCR 距离防抖：防止某帧把「53m」误识成「4m」直接误停
        if (prev !== null && prev >= 18 && val < prev - 15) {
            if (this.pendingDistDrop && Math.abs(this.pendingDistDrop.val - val) <= 4 && Date.now() - this.pendingDistDrop.ts <= 1800) {
                this.pendingDistDrop = null;
                this.lastKnownDistance = val;
                return val;
            }
            this.pendingDistDrop = { val, ts: Date.now() };
            log.debug("忽略异常跳变距离 OCR：{prev}m -> {val}m（等待下一帧二次确认）", prev, val);
            return prev;
        }

        this.pendingDistDrop = null;
        this.lastKnownDistance = val;
        return val;
    }

    async run() {
        log.info("自动寻路任务启动 v1.2.0：模式={mode}，样式={styles}，F交互距离={dist}m，暂停键={key}",
            this.config.continuousMode ? "连续跟任务" : "单次寻路",
            this.config.colorModeLabel,
            this.config.arriveDistance,
            this.config.pauseKey || "未设置"
        );

        let warnedAspect = false;
        while (true) {
            if (this.config.maxMinutes > 0 && Date.now() - this.startTs > this.config.maxMinutes * 60000) {
                log.info("已达到最长运行时长 {m} 分钟，自动停止", this.config.maxMinutes);
                break;
            }

            const interrupted = this.guard.interrupted;
            if (!await this.guard.beginFrame()) {
                await sleep(100);
                continue;
            }

            const now = Date.now();
            if (interrupted) {
                this.lastKnownDistance = this.pendingDistDrop = this.lastDistanceCheckVal = null;
                this.lastDistanceCheckTs = this.lastFrameCheckTs = this.lastFoundMarkerTs = now;
                this.lastOcrTs = this.scanStepsDone = this.stuckCount = this.arriveRetryCount = 0;
                this.lastQuestText = "";
                this.lastVerticalHint = "flat";
                this.vision.lastMarker = null;
                this.lastWorldMarker = null;
                this.lastMarkerNorm = null;
                this.vision.resetMotionBaseline();
                this.online.reset();
            }
            const region = captureGameRegion();
            let moveResult = { didSprint: false, didFineStep: false };
            let action = null;

            try {
                if (!warnedAspect && region.Width * 9 !== region.Height * 16) {
                    warnedAspect = true;
                    log.warn("当前窗口分辨率为 {w}x{h}（非 16:9），已启用按高度自适应缩放；若识别不准建议切回 1920x1080 窗口。",
                        region.Width, region.Height);
                }

                // 1. 判断是否处于可操作界面（支持大世界派蒙 + 秘境/剧情副本退出门 [←]）
                const uiInfo = this.vision.detectPlayableUi(region);
                if (!uiInfo) {
                    this.movement.releaseAll();
                    this.vision.clearOverlay(region);
                    this.vision.resetMotionBaseline();
                    if (this.lastUiMode !== "none") {
                        log.info("检测到进入剧情对话/过场/菜单，已松开按键等待回到可操作画面...");
                        this.lastUiMode = "none";
                    }
                    await this.guard.wait(400);
                    continue;
                }

                if (this.lastUiMode === "none" || (this.lastUiMode !== null && this.lastUiMode !== uiInfo.mode)) {
                    const sceneName = uiInfo.mode === "domain" ? "秘境/剧情副本" : "大世界";
                    log.info("已进入{scene}可操作画面，1.0 秒后开始识别任务点...", sceneName);
                    this.lastUiMode = uiInfo.mode;
                    this.lastFoundMarkerTs = now;
                    this.lastOcrTs = 0;
                    this.stuckCount = 0;
                    this.scanStepsDone = 0;
                    this.arriveRetryCount = 0;
                    this.lastKnownDistance = null;
                    this.pendingDistDrop = null;
                    this.lastDistanceCheckVal = null;
                    this.lastMarkerStyleLog = "";
                    this.lastQuestText = "";
                    this.lastVerticalHint = "flat";
                    this.online.reset();
                    this.firstLoop = true;
                    this.vision.resetMotionBaseline();
                    await this.guard.wait(1000);
                    continue;
                }
                if (this.lastUiMode === null) {
                    this.lastUiMode = uiInfo.mode;
                    log.info("当前场景：{scene}", uiInfo.mode === "domain" ? "秘境/剧情副本" : "大世界");
                }

                // 启动/切场后按一次 V 唤出任务指引光柱
                if (this.firstLoop && this.config.autoPressV) {
                    this.firstLoop = false;
                    if (!this.movement.press("V")) continue;
                    this.lastVPressTs = now;
                    log.info("已按 V 唤出任务追踪指引");
                    await this.guard.wait(600);
                    continue;
                }
                this.firstLoop = false;

                // 2. 自适应 OCR 左侧任务追踪信息
                if (now - this.lastOcrTs >= this._getOcrIntervalMs()) {
                    this.lastOcrTs = now;
                    const quest = this.vision.readQuestTracker(region, uiInfo);
                    if (quest.text && quest.text !== this.lastQuestText) {
                        log.info("当前任务：{txt}", quest.text);
                        if (questName(quest.text) !== questName(this.lastQuestText)) {
                            this.stuckCount = 0;
                        }
                        this.lastQuestText = quest.text;
                    }
                    if (quest.distance !== null) {
                        this._updateDistance(quest.distance, "tracker");
                    }
                    this.lastVerticalHint = quest.verticalHint;
                }

                const online = this.online.active(now, this.guard.session);
                if (online && this.online.hold && now < this.online.nextCall) {
                    this.movement.releaseAll();
                    await this.guard.wait(200);
                    continue;
                }
                // 跨楼层时，仅有距离不足以触发交互。
                const canArrive = () => !online || this.lastVerticalHint === "flat" ||
                    this.vision.detectInteractPrompt(region).found;
                if (this.guard.paused()) continue;
                if (this.lastKnownDistance !== null && this.lastKnownDistance <= this.config.arriveDistance && canArrive()) {
                    this.movement.releaseAll();
                    const prompt = this.vision.detectInteractPrompt(region);
                    this.vision.clearOverlay(region);
                    action = { type: "arrive", prompt, reason: `任务栏距离 ${this.lastKnownDistance}m <= ${this.config.arriveDistance}m` };
                } else {
                    // 4. 检测 3D 视口内的全样式任务标（优先 Python 本地 AI 服务：OpenCV + Depth + A*）
                    let marker = null;
                    let mmMarker = null;
                    let pyDecision = null;
                    let pathPoints = null;

                    if (this.pythonClient && this.config.usePythonService) {
                        const frameFile = this.pythonClient.nextFrameName();
                        if (this.vision.saveNavFrame(region, frameFile)) {
                            const pyRes = await this.pythonClient.navigate({
                                session: this.guard.session,
                                image_path: frameFile,
                                scene: uiInfo.mode,
                                quest_text: this.lastQuestText,
                                distance: this.lastKnownDistance,
                                vertical_hint: this.lastVerticalHint,
                                enabled_styles: this.config.enabledStyleIds,
                                need_depth: this.config.enableDepthAvoid,
                                save_debug: this.config.enablePythonDebug,
                                paimon_box: [uiInfo.x, uiInfo.y, uiInfo.w, uiInfo.h],
                                last_marker_norm: this.lastMarkerNorm
                            });
                            if (pyRes && pyRes.ok) {
                                pyDecision = pyRes;
                                pathPoints = pyRes.path_points || null;
                                if (pyRes.marker && pyRes.marker.found) {
                                    const rw = region.Width;
                                    const rh = region.Height;
                                    const mw = Math.round(pyRes.marker.w * rw);
                                    const mh = Math.round(pyRes.marker.h * rh);
                                    const mcx = pyRes.marker.cx * rw;
                                    const mcy = pyRes.marker.cy * rh;
                                    const mx = Math.round(mcx - mw * 0.5);
                                    const my = Math.round(mcy - mh * 0.5);
                                    const badgeDist = this.vision.readMarkerDistanceBadge(
                                        region,
                                        { x: mx, y: my, w: mw, h: mh },
                                        rh / 1080.0
                                    );
                                    // 红/绿任务标在 Python 侧无 OCR，必须在 BetterGI 侧确认下方出现 xxm 距离标签，防误追血条/植被/红点
                                    const needBadge = pyRes.marker.color === "red" || pyRes.marker.color === "green";
                                    if (!needBadge || badgeDist !== null) {
                                        marker = {
                                            color: pyRes.marker.color,
                                            styleLabel: pyRes.marker.style,
                                            x: mx,
                                            y: my,
                                            w: mw,
                                            h: mh,
                                            cx: mcx,
                                            cy: mcy,
                                            distance: badgeDist,
                                            score: pyRes.marker.score
                                        };
                                        this.lastMarkerNorm = [pyRes.marker.cx, pyRes.marker.cy];
                                    }
                                } else if (pyRes.minimap && pyRes.minimap.found) {
                                    mmMarker = {
                                        color: pyRes.minimap.color,
                                        angle: pyRes.minimap.angle_deg,
                                        screenX: pyRes.minimap.screen_x * region.Width,
                                        screenY: pyRes.minimap.screen_y * region.Height
                                    };
                                }
                            }
                        }
                    }

                    // Python 服务不可用或兼容模式时，回退到本地 JS 视觉识别
                    if (!pyDecision) {
                        marker = this.vision.findWorldQuestMarker(region);
                        mmMarker = marker ? null : this.vision.findMinimapMarkerAngle(region, uiInfo);
                        if (marker) {
                            this.lastMarkerNorm = [marker.cx / region.Width, marker.cy / region.Height];
                        }
                    }
                    this.lastWorldMarker = marker;

                    // 识别可能耗时较长，先让热键回调有机会处理。
                    if (!await this.guard.wait(1)) continue;
                    this.vision.drawOverlay(region, marker, mmMarker, pathPoints);

                    if (marker) {
                        this.lastFoundMarkerTs = now;
                        this.scanStepsDone = 0;

                        if (marker.styleLabel && marker.styleLabel !== this.lastMarkerStyleLog) {
                            this.lastMarkerStyleLog = marker.styleLabel;
                            log.info("锁定任务标记：{style}{dist}",
                                marker.styleLabel,
                                marker.distance !== null ? ` (${marker.distance}m)` : ""
                            );
                        }

                        // 若 3D 标记自带下方 xxm 距离，直接融合更新
                        if (marker.distance !== null) {
                            this._updateDistance(marker.distance, "3d_marker");
                        }

                        // 优先判断 3D 实时距离是否已经 <= arriveDistance (1m)
                        if (this.lastKnownDistance !== null && this.lastKnownDistance <= this.config.arriveDistance && canArrive()) {
                            this.movement.releaseAll();
                            const prompt = this.vision.detectInteractPrompt(region);
                            this.vision.clearOverlay(region);
                            action = { type: "arrive", prompt, reason: `靠近任务点 ${this.lastKnownDistance}m <= ${this.config.arriveDistance}m` };
                        } else if (this.lastKnownDistance !== null && this.lastKnownDistance <= this.config.promptEarlyArriveDistance) {
                            // 极近距离（<= 2.2m）如果已出现 F 交互提示（比如 NPC 碰撞体挡在 1.3m），提前交互以免撞墙空转
                            const prompt = this.vision.detectInteractPrompt(region);
                            if (prompt.found) {
                                this.movement.releaseAll();
                                this.vision.clearOverlay(region);
                                action = { type: "arrive", prompt, reason: `距离 ${this.lastKnownDistance}m 已出现交互提示` };
                            }
                        }

                        const reason = online && !action && this.online.reason(this, now, false, false);
                        if (reason) action = { type: "online", reason };
                        if (!action) {
                            if (this.config.autoPressV && now - this.lastVPressTs >= this.config.vPeriodicMs) {
                                if (!this.movement.press("V")) continue;
                                this.lastVPressTs = now;
                            }

                            if (pyDecision && pyDecision.depth_used && pyDecision.obstacle_ahead) {
                                if (now - this.lastObstacleLogTs > 1500) {
                                    this.lastObstacleLogTs = now;
                                    log.info("深度+A* 避障：{reason}（{ms}ms）", pyDecision.reason, pyDecision.cost_ms);
                                }
                                action = {
                                    type: "avoid_strafe",
                                    dir: pyDecision.action === "left" || pyDecision.action === "right" ? pyDecision.action : null,
                                    yawDeg: pyDecision.yaw_deg,
                                    dpi: genshin.screenDpiScale
                                };
                            } else {
                                moveResult = this.movement.steerToMarker(marker, region.Width, region.Height, this.lastKnownDistance, now);
                            }

                            // 卡住检测
                            if (this.movement.isMovingForward() && !moveResult.didFineStep) {
                                let isStuck = false;
                                if (now - this.lastDistanceCheckTs >= this.config.stuckDistanceCheckMs) {
                                    if (this.lastDistanceCheckVal !== null && this.lastKnownDistance !== null) {
                                        if (this.lastKnownDistance >= this.lastDistanceCheckVal) {
                                            isStuck = true;
                                        }
                                    }
                                    this.lastDistanceCheckTs = now;
                                    this.lastDistanceCheckVal = this.lastKnownDistance;
                                }
                                if (!isStuck && now - this.lastFrameCheckTs >= this.config.stuckFrameCheckMs) {
                                    this.lastFrameCheckTs = now;
                                    const motion = this.vision.computeFrameMotion(region);
                                    if (motion < 0.018) {
                                        isStuck = true;
                                    }
                                }
                                if (isStuck) {
                                    action = { type: "stuck" };
                                }
                            } else {
                                this.lastDistanceCheckTs = now;
                                this.lastFrameCheckTs = now;
                            }
                        }
                    } else {
                        // 未找到 3D 任务标：可能已经走到 1m~3m 内重合或遮挡
                        if (this.lastKnownDistance !== null && this.lastKnownDistance <= this.config.vanishArriveDistance) {
                            const prompt = this.vision.detectInteractPrompt(region);
                            if (prompt.found || (this.lastKnownDistance <= this.config.arriveDistance + 0.5 && canArrive())) {
                                this.movement.releaseAll();
                                action = {
                                    type: "arrive",
                                    prompt,
                                    reason: prompt.found
                                        ? `近距离 ${this.lastKnownDistance}m 出现交互提示`
                                        : `近距离 ${this.lastKnownDistance}m 图标消失`
                                };
                            }
                        }

                        const reason = online && !action && this.online.reason(this, now, true, false);
                        if (reason) action = { type: "online", reason };
                        if (!action) {
                            this.movement.forward(false);
                            const lostMs = now - this.lastFoundMarkerTs;

                            if (this.config.autoPressV && lostMs > 1200 && now - this.lastVPressTs >= this.config.vInitialCooldownMs) {
                                if (!this.movement.press("V")) continue;
                                this.lastVPressTs = now;
                                log.info("暂未看到 3D 任务标记，补按 V 刷新指引");
                                await this.guard.wait(500);
                            } else if (mmMarker) {
                                const camAngle = this.vision.getCameraAngleSafe(region);
                                if (camAngle !== null) {
                                    const turnDeg = this.vision.computeAngleTurnDelta(camAngle, mmMarker.angle);
                                    if (Math.abs(turnDeg) > 10) {
                                        action = { type: "turn_angle", deg: turnDeg, dpi: genshin.screenDpiScale };
                                    } else {
                                        this.movement.forward(true);
                                    }
                                } else {
                                    action = { type: "scan", stepDeg: 45, dpi: genshin.screenDpiScale };
                                }
                            } else if (lostMs > 900) {
                                action = { type: "scan", stepDeg: 50, dpi: genshin.screenDpiScale };
                            }
                        }
                    }
                }
            } finally {
                region.Dispose();
            }

            if (moveResult.didSprint) {
                await this.movement.finishSprintTap(80);
            } else if (moveResult.didFineStep) {
                await this.movement.finishFineStep(170);
            }

            if (this.guard.paused()) continue;
            if (action) {
                if (action.type === "online") {
                    await this.online.guide(this, action.reason);
                } else if (action.type === "arrive") {
                    const done = await this._handleArrive(action.prompt, action.reason);
                    if (done) break;
                } else if (action.type === "stuck") {
                    const reason = this.online.reason(this, Date.now(), false, true);
                    if (reason && this.stuckCount < this.config.maxStuckRecoveries) {
                        this.stuckCount++;
                        await this.online.guide(this, reason);
                        continue;
                    }
                    const abort = await this._handleStuck();
                    if (abort) break;
                } else if (action.type === "avoid_strafe") {
                    await this.movement.turnByAngle(action.yawDeg, action.dpi);
                    if (action.dir) {
                        const key = action.dir === "left" ? "A" : "D";
                        this.movement.forward(false);
                        this.movement.setKey(key, true);
                        try {
                            await this.guard.wait(260);
                            this.movement.forward(true);
                            await this.guard.wait(180);
                        } finally {
                            this.movement.setKey(key, false);
                        }
                    } else {
                        this.movement.forward(true);
                        await this.guard.wait(180);
                    }
                } else if (action.type === "turn_angle") {
                    log.debug("根据小地图转向 {deg}°", Math.round(action.deg));
                    await this.movement.turnByAngle(action.deg, action.dpi);
                    await this.guard.wait(160);
                } else if (action.type === "scan") {
                    this.scanStepsDone++;
                    if (this.scanStepsDone > this.config.maxScanSteps) {
                        if (this.config.continuousMode) {
                            log.warn("环视一周仍未发现任务标记，暂停 2 秒后重试（可能正在解谜或无追踪任务）");
                            this.scanStepsDone = 0;
                            await this.guard.wait(2000);
                        } else {
                            log.warn("环视一周仍未发现任务标记，停止单次寻路");
                            break;
                        }
                    } else {
                        await this.movement.turnByAngle(action.stepDeg, action.dpi);
                        await this.guard.wait(220);
                    }
                }
            } else {
                await this.guard.wait(this.config.loopIntervalMs);
            }
        }
    }

    async _handleArrive(prompt, reason) {
        this.online.reset();
        this.arrivedCount++;
        log.info("到达任务点（{reason}），交互提示：{txt}", reason, prompt.found ? prompt.text : "无");

        if (this.config.autoInteract) {
            const tries = prompt.found ? 3 : 2;
            let enteredNonMain = false;
            for (let i = 0; i < tries; i++) {
                if (!this.movement.press("F")) return false;
                log.info("已按下键盘 F（第 {n}/{t} 次）", i + 1, tries);
                if (!await this.guard.wait(650)) return false;
                const check = captureGameRegion();
                let stillPlayable = true;
                try {
                    stillPlayable = !!this.vision.detectPlayableUi(check);
                } finally {
                    check.Dispose();
                }
                if (!stillPlayable) {
                    log.info("已触发交互进入剧情/加载界面");
                    enteredNonMain = true;
                    break;
                }
            }

            if (!enteredNonMain && this.config.continuousMode) {
                this.arriveRetryCount++;
                if (this.arriveRetryCount <= 2) {
                    log.info("未进入对话/加载界面，向前轻移一小步重试（{n}/2）", this.arriveRetryCount);
                    this.movement.forward(true);
                    if (!await this.guard.wait(320)) return false;
                    this.movement.forward(false);
                } else {
                    log.warn("多次按 F 未触发交互（可能有高低差或需要手动操作），等待 1.8 秒后继续检查");
                    if (!await this.guard.wait(1800)) return false;
                    this.arriveRetryCount = 0;
                }
            } else {
                this.arriveRetryCount = 0;
            }
        } else if (this.config.continuousMode) {
            log.info("已到达任务点（未开启自动按 F），等待你手动交互...");
            if (!await this.guard.wait(1500)) return false;
        }

        if (!this.config.continuousMode) {
            log.info("单次寻路已完成");
            return true;
        }

        this.stuckCount = 0;
        this.lastKnownDistance = null;
        this.pendingDistDrop = null;
        this.lastDistanceCheckVal = null;
        this.lastOcrTs = 0;
        this.vision.resetMotionBaseline();
        await this.guard.wait(750);
        return false;
    }

    async _handleStuck() {
        this.stuckCount++;
        if (this.stuckCount > this.config.maxStuckRecoveries) {
            log.warn("连续脱困 {n} 次仍未前进，为避免误操作已自动停止，请手动检查地形/障碍", this.stuckCount - 1);
            return true;
        }

        if (this.stuckCount === 1) {
            log.info("检测到可能卡住，尝试跳跃越障（第 {n} 次）", this.stuckCount);
            await this.movement.jump();
        } else if (this.stuckCount % 3 === 0) {
            log.info("检测到持续卡住，补按 V 并重置视角方向（第 {n} 次）", this.stuckCount);
            this.movement.forward(false);
            if (this.config.autoPressV) {
                if (!this.movement.press("V")) return false;
                this.lastVPressTs = Date.now();
            }
            await this.guard.wait(500);
        } else {
            log.info("检测到卡住，尝试侧移+跳跃绕障（第 {n} 次）", this.stuckCount);
            await this.movement.strafeUnstuck();
        }

        this.lastDistanceCheckTs = Date.now();
        this.lastFrameCheckTs = Date.now();
        this.vision.resetMotionBaseline();
        return false;
    }
}
