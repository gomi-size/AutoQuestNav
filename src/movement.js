/**
 * 安全的键鼠控制封装：记录按下的按键，保证暂停、切出主界面、异常或退出时全部释放。
 */
export class MovementController {
    constructor(config, guard) {
        this.config = config;
        this.guard = guard;
        this.held = {
            W: false,
            A: false,
            S: false,
            D: false,
            LSHIFT: false
        };
        this.lastSprintTs = 0;
        this.strafeSign = 1;
    }

    setKey(key, down) {
        const k = key.toUpperCase();
        if (down) {
            if (this.guard.paused()) return;
            if (!this.held[k]) {
                keyDown(k);
                this.held[k] = true;
            }
        } else {
            if (this.held[k]) {
                keyUp(k);
                this.held[k] = false;
            }
        }
    }

    forward(down) {
        this.setKey("W", down);
    }

    releaseAll() {
        const keys = Object.keys(this.held);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (this.held[k]) {
                try {
                    keyUp(k);
                } catch (e) {
                    log.debug("释放按键失败 {k}: {err}", k, String(e));
                }
                this.held[k] = false;
            }
        }
    }

    isMovingForward() {
        return !!this.held.W;
    }

    press(key) {
        if (this.guard.paused()) return false;
        keyPress(key);
        return true;
    }

    turnHorizontal(dx) {
        if (!Number.isFinite(dx) || Math.abs(dx) < 1 || this.guard.paused()) {
            return;
        }
        const limit = this.config.maxYawStep;
        const clamped = Math.max(-limit, Math.min(limit, Math.round(dx)));
        moveMouseBy(clamped, 0);
    }

    turnVertical(dy) {
        if (!Number.isFinite(dy) || Math.abs(dy) < 1 || this.guard.paused()) {
            return;
        }
        const clamped = Math.max(-140, Math.min(140, Math.round(dy)));
        moveMouseBy(0, clamped);
    }

    /**
     * 朝目标标记转向并移动。
     * 返回 { didSprint, didFineStep }
     */
    steerToMarker(marker, width, height, distance, now) {
        const normErrX = (marker.cx - width * 0.5) / width;
        const absErrX = Math.abs(normErrX);

        if (absErrX >= this.config.yawDeadzoneRatio) {
            const dx = normErrX * this.config.yawGain * width;
            this.turnHorizontal(dx);
        }

        // 只在目标贴近上下边缘时轻微调整俯仰角，避免压成纯俯视角看不见前方的门图标
        const fy = marker.cy / height;
        if (fy < 0.14) {
            this.turnVertical(-Math.round((0.20 - fy) * 320));
        } else if (fy > 0.72) {
            this.turnVertical(Math.round((fy - 0.66) * 320));
        }

        // 偏差过大时先松开 W 转身，防止侧跑掉崖
        if (absErrX > this.config.moveAlignRatio) {
            this.forward(false);
            return { didSprint: false, didFineStep: false };
        }

        // 距离 <= fineStepDistance (5m) 时采用短脉冲碎步前进，避免冲过 1m 判定区
        if (distance !== null && distance <= this.config.fineStepDistance) {
            this.setKey("LSHIFT", false);
            this.forward(true);
            return { didSprint: false, didFineStep: true };
        }

        this.forward(true);

        const canSprint = this.config.enableSprint
            && absErrX <= this.config.sprintAlignRatio
            && (distance === null || distance > this.config.sprintMinDistance)
            && now - this.lastSprintTs >= this.config.sprintCooldownMs;

        if (canSprint) {
            this.lastSprintTs = now;
            this.setKey("LSHIFT", true);
            return { didSprint: true, didFineStep: false };
        }

        return { didSprint: false, didFineStep: false };
    }

    async finishSprintTap(durationMs = 80) {
        if (this.held.LSHIFT) {
            await this.guard.wait(durationMs);
            this.setKey("LSHIFT", false);
        }
    }

    async finishFineStep(durationMs = 170) {
        await this.guard.wait(durationMs);
        this.forward(false);
    }

    async jump() {
        if (this.press("SPACE")) await this.guard.wait(180);
    }

    async strafeUnstuck() {
        const strafeKey = this.strafeSign > 0 ? "D" : "A";
        this.strafeSign = -this.strafeSign;

        this.forward(false);
        this.setKey(strafeKey, true);
        try {
            if (!await this.guard.wait(420)) return;
            if (!this.press("SPACE") || !await this.guard.wait(220)) return;
            this.forward(true);
            await this.guard.wait(360);
        } finally {
            this.setKey(strafeKey, false);
        }
    }

    async turnByAngle(angleDeg, dpiScale) {
        // 经验换算：约 1 度 ≈ 12 像素（1080p，受游戏内镜头灵敏度影响）
        const safeDpi = Number.isFinite(dpiScale) && dpiScale > 0 ? dpiScale : 1;
        const px = Math.round(angleDeg * 12 / safeDpi);
        const stepLimit = this.config.maxYawStep;
        let remaining = px;
        while (Math.abs(remaining) > 0) {
            const step = Math.sign(remaining) * Math.min(stepLimit, Math.abs(remaining));
            if (this.guard.paused()) return;
            this.turnHorizontal(step);
            remaining -= step;
            if (Math.abs(remaining) > 0) {
                if (!await this.guard.wait(45)) return;
            }
        }
    }
}
