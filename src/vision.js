/**
 * 视觉识别模块（v1.2.0）：
 * 1. 可操作界面检测：同时识别「大世界派蒙图标」与「秘境/剧情副本左上角白色退出门图标 [←]」，并识别剧情对话按钮
 * 2. 左侧任务追踪 OCR（距离 m、高处/低处提示、任务文本）
 * 3. 全类型 3D 任务标记检测：黄/蓝/紫/红/绿 + 闭运算融合内部图标 + 深色描边校验 + 多模板匹配 + 图标下方「xxm」距离标签 OCR 强确认
 * 4. 小地图任务标记兜底定位（支持多颜色点标 + 任务区域光圈质心）
 * 5. 到达后 F 交互提示检测
 * 6. 帧差异卡死检测
 */

import { QUEST_STYLE_SPECS, QUEST_TEMPLATE_FILES } from "./questStyles.js";

const cv = (typeof OpenCvSharp !== "undefined" && OpenCvSharp.OpenCvSharp)
    ? OpenCvSharp.OpenCvSharp
    : OpenCvSharp;
const Cv2 = cv.Cv2;

const INTERACT_KEYWORDS = [
    "进入", "对话", "交谈", "调查", "开启", "打开",
    "查看", "检查", "触摸", "敲门", "领取", "开始",
    "交互", "继续", "触发", "阅读", "观察", "聆听",
    "前往", "返回", "离开", "激活", "启动", "拾取",
    "提交", "交付", "确认", "使用"
];

function safeDispose(obj) {
    if (obj && typeof obj.Dispose === "function") {
        try {
            obj.Dispose();
        } catch {
            // 忽略重复释放
        }
    }
}

function clampRect(x, y, w, h, maxW, maxH) {
    const rx = Math.max(0, Math.min(maxW - 1, Math.round(x)));
    const ry = Math.max(0, Math.min(maxH - 1, Math.round(y)));
    const rw = Math.max(0, Math.min(maxW - rx, Math.round(w)));
    const rh = Math.max(0, Math.min(maxH - ry, Math.round(h)));
    return { x: rx, y: ry, w: rw, h: rh };
}

function loadMatSafe(relativePath) {
    try {
        const mat = file.ReadImageMatSync(relativePath);
        if (!mat || (typeof mat.Empty === "function" && mat.Empty())) {
            safeDispose(mat);
            log.warn("模板图片为空: {path}", relativePath);
            return null;
        }
        return mat;
    } catch (e) {
        log.warn("读取模板图片失败 {path}: {err}", relativePath, String(e));
        return null;
    }
}

function getContourBbox(contour) {
    const len = contour.Length;
    let minX = 1e9;
    let minY = 1e9;
    let maxX = -1e9;
    let maxY = -1e9;
    for (let i = 0; i < len; i++) {
        const p = contour[i];
        if (p.X < minX) minX = p.X;
        if (p.Y < minY) minY = p.Y;
        if (p.X > maxX) maxX = p.X;
        if (p.Y > maxY) maxY = p.Y;
    }
    return {
        x: minX,
        y: minY,
        w: maxX - minX + 1,
        h: maxY - minY + 1
    };
}

function normalizeAngle(deg) {
    let a = (deg + 180) % 360;
    if (a < 0) a += 360;
    return a - 180;
}

function parseDistanceMeters(text) {
    if (!text) return null;
    const cleaned = String(text)
        .replace(/\s+/g, "")
        .replace(/rn/gi, "m")
        .replace(/米/g, "m")
        .replace(/O/g, "0");
    const m = cleaned.match(/(\d{1,4})m/i);
    if (!m) return null;
    const val = parseInt(m[1], 10);
    if (!Number.isFinite(val) || val < 0 || val > 5000) return null;
    return val;
}

function parseVerticalHint(text) {
    if (!text) return "flat";
    if (/高处|上方|向上|上面/.test(text)) return "up";
    if (/低处|下方|向下|下面/.test(text)) return "down";
    return "flat";
}

function getListCount(list) {
    if (!list) return 0;
    if (typeof list.Count === "number") return list.Count;
    if (typeof list.length === "number") return list.length;
    return 0;
}

export class QuestVision {
    constructor(config) {
        this.config = config;

        // UI 状态模板
        this.rawPaimon = loadMatSafe("Assets/paimon_menu.png");
        this.rawInDomain = loadMatSafe("Assets/in_domain.png");
        this.rawDisabledUi = loadMatSafe("Assets/disabled_ui.png");
        this.rawFKey = loadMatSafe("Assets/F.png");

        // 全类型任务标模板
        this.rawTemplates = {};
        const tplKeys = Object.keys(QUEST_TEMPLATE_FILES);
        for (let i = 0; i < tplKeys.length; i++) {
            const k = tplKeys[i];
            this.rawTemplates[k] = loadMatSafe(QUEST_TEMPLATE_FILES[k]);
        }

        this.cachedScaleKey = "";
        this.scaledPaimon = null;
        this.scaledInDomain = null;
        this.scaledDisabledUi = null;
        this.scaledFKey = null;
        this.scaledTemplates = {};

        this.activeStyles = QUEST_STYLE_SPECS.filter(
            (spec) => config.enabledStyleIds.indexOf(spec.id) !== -1
        );

        this.hudMaskCache = null;
        this.hudMaskKey = "";
        this.prevSmallGray = null;

        this.lastMarker = null;
        this.debugPenTarget = null;
        this.debugPenMinimap = null;
        this.debugPenPath = null;
        try {
            this.debugPenTarget = new Pen(Color.Lime, 2);
            this.debugPenMinimap = new Pen(Color.Orange, 2);
            this.debugPenPath = new Pen(Color.Cyan, 2);
        } catch {
            // 某些环境不支持自定义 Pen 时降级忽略绘制
        }
    }

    ensureScaledAssets(width, height) {
        const scale = height / 1080.0;
        const key = `${width}x${height}`;
        if (this.cachedScaleKey === key) {
            return scale;
        }

        safeDispose(this.scaledPaimon);
        safeDispose(this.scaledInDomain);
        safeDispose(this.scaledDisabledUi);
        safeDispose(this.scaledFKey);
        const oldKeys = Object.keys(this.scaledTemplates);
        for (let i = 0; i < oldKeys.length; i++) {
            safeDispose(this.scaledTemplates[oldKeys[i]]);
        }
        this.scaledTemplates = {};

        this.scaledPaimon = this._scaleTemplate(this.rawPaimon, scale, false);
        // in_domain.png 使用纯绿 (0,255,0) 抠图遮罩，缩放必须使用 Nearest 以保留精确绿幕值
        this.scaledInDomain = this._scaleTemplate(this.rawInDomain, scale, true);
        this.scaledDisabledUi = this._scaleTemplate(this.rawDisabledUi, scale, false);
        this.scaledFKey = this._scaleTemplate(this.rawFKey, scale, false);

        const tplKeys = Object.keys(this.rawTemplates);
        for (let i = 0; i < tplKeys.length; i++) {
            const k = tplKeys[i];
            this.scaledTemplates[k] = this._scaleTemplate(this.rawTemplates[k], scale, false);
        }

        this.cachedScaleKey = key;
        return scale;
    }

    _scaleTemplate(mat, scale, nearest) {
        if (!mat) return null;
        if (Math.abs(scale - 1.0) < 0.03) {
            return mat.Clone();
        }
        const tw = Math.max(8, Math.round(mat.Cols * scale));
        const th = Math.max(8, Math.round(mat.Rows * scale));
        const dst = new cv.Mat();
        const interp = nearest ? cv.InterpolationFlags.Nearest : cv.InterpolationFlags.Area;
        Cv2.Resize(mat, dst, new cv.Size(tw, th), 0, 0, interp);
        return dst;
    }

    getHudExcludeMask(width, height) {
        const key = `${width}x${height}`;
        if (this.hudMaskCache && this.hudMaskKey === key) {
            return this.hudMaskCache;
        }
        safeDispose(this.hudMaskCache);

        const mask = new cv.Mat(height, width, cv.MatType.CV_8UC1, new cv.Scalar(255));
        const black = new cv.Scalar(0);

        const regions = [
            // 左上：派蒙/秘境退出按钮 + 小地图 + 任务追踪文字
            clampRect(0, 0, width * 0.24, height * 0.36, width, height),
            // 顶部左侧菜单图标与红点角标
            clampRect(0, 0, width * 0.38, height * 0.11, width, height),
            // 右上：功能图标 + 延迟
            clampRect(width * 0.65, 0, width * 0.35, height * 0.14, width, height),
            // 右侧：队伍列表 + 大招图标
            clampRect(width * 0.79, height * 0.24, width * 0.21, height * 0.76, width, height),
            // 左下：聊天 + BetterGI 日志遮罩
            clampRect(0, height * 0.50, width * 0.35, height * 0.50, width, height),
            // 右下：技能按键 + UID
            clampRect(width * 0.66, height * 0.68, width * 0.34, height * 0.32, width, height),
            // 底部居中：血条与等级
            clampRect(width * 0.33, height * 0.87, width * 0.34, height * 0.13, width, height)
        ];

        for (let i = 0; i < regions.length; i++) {
            const r = regions[i];
            if (r.w > 0 && r.h > 0) {
                Cv2.Rectangle(mask, new cv.Rect(r.x, r.y, r.w, r.h), black, -1);
            }
        }

        this.hudMaskCache = mask;
        this.hudMaskKey = key;
        return mask;
    }

    _toBgrMat(srcMat) {
        if (srcMat.Channels() === 4) {
            const bgr = new cv.Mat();
            Cv2.CvtColor(srcMat, bgr, cv.ColorConversionCodes.BGRA2BGR);
            return { mat: bgr, owned: true };
        }
        return { mat: srcMat, owned: false };
    }

    /**
     * 生成多个 HSV 范围合并后的二值掩码（用于处理红色跨 0/179 色相环）
     */
    _buildColorMask(hsv, ranges, dst) {
        let initialized = false;
        const tmp = new cv.Mat();
        try {
            for (let i = 0; i < ranges.length; i++) {
                const rg = ranges[i];
                const lo = new cv.Scalar(rg.lower[0], rg.lower[1], rg.lower[2]);
                const hi = new cv.Scalar(rg.upper[0], rg.upper[1], rg.upper[2]);
                if (!initialized) {
                    Cv2.InRange(hsv, lo, hi, dst);
                    initialized = true;
                } else {
                    Cv2.InRange(hsv, lo, hi, tmp);
                    Cv2.BitwiseOr(dst, tmp, dst);
                }
            }
        } finally {
            safeDispose(tmp);
        }
        return initialized;
    }

    /**
     * 判断是否处于可自由移动的游戏界面（大世界或秘境/剧情副本）。
     * 返回：{ mode: "overworld" | "domain", x, y, w, h } 或 null（对话/过场/菜单/加载）
     */
    detectPlayableUi(region) {
        const w = region.Width;
        const h = region.Height;
        this.ensureScaledAssets(w, h);
        const topLeft = clampRect(0, 0, w * 0.14, h * 0.15, w, h);

        // 先检测是否在剧情对话界面（若在对话，直接视为不可移动）
        if (this.scaledDisabledUi && w >= this.scaledDisabledUi.Cols && h >= this.scaledDisabledUi.Rows) {
            const talkRoi = clampRect(0, 0, w * 0.25, h * 0.18, w, h);
            if (talkRoi.w >= this.scaledDisabledUi.Cols && talkRoi.h >= this.scaledDisabledUi.Rows) {
                const talkRo = RecognitionObject.TemplateMatch(this.scaledDisabledUi);
                talkRo.Threshold = 0.78;
                talkRo.RegionOfInterest = new cv.Rect(talkRoi.x, talkRoi.y, talkRoi.w, talkRoi.h);
                const talkRes = region.Find(talkRo);
                if (talkRes && !talkRes.IsEmpty()) {
                    return null;
                }
            }
        }

        // 1. 大世界：派蒙菜单图标
        if (this.scaledPaimon && topLeft.w >= this.scaledPaimon.Cols && topLeft.h >= this.scaledPaimon.Rows) {
            const ro = RecognitionObject.TemplateMatch(this.scaledPaimon);
            ro.Threshold = 0.68;
            ro.RegionOfInterest = new cv.Rect(topLeft.x, topLeft.y, topLeft.w, topLeft.h);
            const res = region.Find(ro);
            if (res && !res.IsEmpty()) {
                return { mode: "overworld", x: res.X, y: res.Y, w: res.Width, h: res.Height };
            }
        }

        // 2. 秘境 / 剧情副本（如邪眼实验现场）：左上角白色圆圈退出门 [←] 图标
        if (this.scaledInDomain && topLeft.w >= this.scaledInDomain.Cols && topLeft.h >= this.scaledInDomain.Rows) {
            const ro = RecognitionObject.TemplateMatch(this.scaledInDomain, true);
            ro.Threshold = 0.62;
            ro.RegionOfInterest = new cv.Rect(topLeft.x, topLeft.y, topLeft.w, topLeft.h);
            const res = region.Find(ro);
            if (res && !res.IsEmpty()) {
                // 防止纯白加载画面或纯黑过场误匹配
                const subRect = clampRect(res.X, res.Y, res.Width, res.Height, w, h);
                if (subRect.w > 0 && subRect.h > 0) {
                    const sub = new cv.Mat(region.SrcMat, new cv.Rect(subRect.x, subRect.y, subRect.w, subRect.h));
                    let meanBright = 0;
                    try {
                        const mean = Cv2.Mean(sub);
                        meanBright = (mean.Val0 + mean.Val1 + mean.Val2) / 3.0;
                    } finally {
                        safeDispose(sub);
                    }
                    if (meanBright > 8 && meanBright < 232) {
                        return { mode: "domain", x: res.X, y: res.Y, w: res.Width, h: res.Height };
                    }
                }
            }
        }

        return null;
    }

    /**
     * 识别左侧任务追踪区的距离、高低提示与文本（兼容大世界和秘境左上角锚点）
     */
    readQuestTracker(region, uiInfo) {
        const w = region.Width;
        const h = region.Height;
        const s = h / 1080.0;

        let roi;
        if (uiInfo) {
            // 大世界派蒙约 (30,15) 38x40；秘境退出按钮约 (30,16) 55x55，两者底部下方任务栏区域一致
            roi = clampRect(
                Math.max(0, uiInfo.x - Math.round(14 * s)),
                uiInfo.y + Math.round(190 * s),
                Math.round(370 * s),
                Math.round(150 * s),
                w,
                h
            );
        } else {
            roi = clampRect(w * 0.005, h * 0.19, w * 0.24, h * 0.18, w, h);
        }

        if (roi.w < 40 || roi.h < 30) {
            return { text: "", distance: null, verticalHint: "flat" };
        }

        const ro = RecognitionObject.Ocr(roi.x, roi.y, roi.w, roi.h);
        const list = region.FindMulti(ro);
        const count = getListCount(list);

        const parts = [];
        let distance = null;
        let verticalHint = "flat";

        for (let i = 0; i < count; i++) {
            const item = list[i];
            const txt = String(item.Text || "").trim();
            if (!txt) continue;
            parts.push(txt);
            const d = parseDistanceMeters(txt);
            if (d !== null && (distance === null || txt.length <= 12)) {
                distance = d;
            }
            const vh = parseVerticalHint(txt);
            if (vh !== "flat") {
                verticalHint = vh;
            }
        }

        const fullText = parts.join(" | ");
        if (distance === null) {
            distance = parseDistanceMeters(fullText);
        }
        if (verticalHint === "flat") {
            verticalHint = parseVerticalHint(fullText);
        }

        return {
            text: fullText,
            distance,
            verticalHint
        };
    }

    /**
     * 读取 3D 任务标记正下方的白色距离文字（例如「54m」、「1m」）
     */
    readMarkerDistanceBadge(region, box, s) {
        const w = region.Width;
        const h = region.Height;
        const badgeRoi = clampRect(
            box.x - Math.round(28 * s),
            box.y + box.h - Math.round(2 * s),
            box.w + Math.round(56 * s),
            Math.round(40 * s),
            w,
            h
        );
        if (badgeRoi.w < 24 || badgeRoi.h < 14) {
            return null;
        }
        const ro = RecognitionObject.Ocr(badgeRoi.x, badgeRoi.y, badgeRoi.w, badgeRoi.h);
        const list = region.FindMulti(ro);
        const count = getListCount(list);
        for (let i = 0; i < count; i++) {
            const d = parseDistanceMeters(list[i].Text);
            if (d !== null) {
                return d;
            }
        }
        return null;
    }

    /**
     * 在 3D 视口内检测所有启用样式的任务标记（黄/蓝/紫/红/绿）。
     * 采用：HSV 多区间掩码 + 闭运算融合内部图标 + 外圈深色描边校验 + 多模板匹配 + 下方 xxm 距离文字 OCR 强确认。
     */
    findWorldQuestMarker(region) {
        const w = region.Width;
        const h = region.Height;
        const s = this.ensureScaledAssets(w, h);
        const now = Date.now();

        const bgrWrap = this._toBgrMat(region.SrcMat);
        const bgr = bgrWrap.mat;
        const hsv = new cv.Mat();
        const darkMask = new cv.Mat();
        const hudMask = this.getHudExcludeMask(w, h);

        const candidates = [];
        try {
            Cv2.CvtColor(bgr, hsv, cv.ColorConversionCodes.BGR2HSV);
            // 暗色描边掩码（V < 120）
            Cv2.InRange(hsv, new cv.Scalar(0, 0, 0), new cv.Scalar(179, 255, 120), darkMask);

            const kSize = Math.max(5, Math.round(9 * s));
            const kernel = Cv2.GetStructuringElement(cv.MorphShapes.Rect, new cv.Size(kSize, kSize));
            try {
                for (let si = 0; si < this.activeStyles.length; si++) {
                    const spec = this.activeStyles[si];
                    const found = this._collectColorCandidates(hsv, darkMask, hudMask, kernel, spec, w, h, s, now);
                    for (let fi = 0; fi < found.length; fi++) {
                        candidates.push(found[fi]);
                    }
                }
            } finally {
                safeDispose(kernel);
            }
        } finally {
            safeDispose(darkMask);
            safeDispose(hsv);
            if (bgrWrap.owned) {
                safeDispose(bgr);
            }
        }

        // 先按初步得分排序，只对前 3 个候选做多模板匹配 + 距离文字 OCR，兼顾精度和帧率
        candidates.sort((a, b) => b.baseScore - a.baseScore);
        let best = null;
        const checkCount = Math.min(3, candidates.length);
        const pad = Math.max(4, Math.round(8 * s));

        for (let i = 0; i < checkCount; i++) {
            const cand = candidates[i];
            const spec = cand.spec;
            let score = cand.baseScore;
            let matchedTemplate = null;

            // 多模板匹配核验（菱形 / 双层尖刺菱形 / 门入口 / 蓝菱形）
            for (let ti = 0; ti < spec.templates.length; ti++) {
                const tInfo = spec.templates[ti];
                const tplMat = this.scaledTemplates[tInfo.key];
                if (!tplMat) continue;
                const sr = clampRect(cand.x - pad * 2, cand.y - pad * 2, cand.w + pad * 4, cand.h + pad * 4, w, h);
                if (sr.w < tplMat.Cols || sr.h < tplMat.Rows) continue;

                const ro = RecognitionObject.TemplateMatch(tplMat);
                ro.Threshold = tInfo.threshold;
                ro.RegionOfInterest = new cv.Rect(sr.x, sr.y, sr.w, sr.h);
                const tm = region.Find(ro);
                if (tm && !tm.IsEmpty()) {
                    score += 0.40;
                    matchedTemplate = tInfo.name;
                    break;
                }
            }

            // 读取图标正下方「xxm」距离标签（如 54m / 1m）
            const badgeDist = this.readMarkerDistanceBadge(region, cand, s);
            if (badgeDist !== null) {
                score += 0.65;
            }

            // 严格过滤规则（红/绿要求必须读到 xxm；蓝/紫若无模板且无 xxm 则要求高深色描边）
            if (spec.requireDistanceBadge && badgeDist === null) {
                continue;
            }
            if (
                spec.requireBadgeOrTemplateIfLowDark &&
                badgeDist === null &&
                !matchedTemplate &&
                cand.darkRatio < spec.requireBadgeOrTemplateIfLowDark
            ) {
                continue;
            }

            if (!best || score > best.score) {
                best = {
                    color: spec.id,
                    styleLabel: matchedTemplate || spec.label,
                    x: cand.x,
                    y: cand.y,
                    w: cand.w,
                    h: cand.h,
                    cx: cand.cx,
                    cy: cand.cy,
                    darkRatio: cand.darkRatio,
                    fill: cand.fill,
                    distance: badgeDist,
                    matchedTemplate: !!matchedTemplate,
                    score
                };
            }
        }

        // 兜底：若颜色筛选全部未命中（例如逆光/过曝），用所有已启用颜色的模板全图匹配一次
        if (!best) {
            best = this._fallbackTemplateSearch(region, w, h, s);
        }

        if (best) {
            this.lastMarker = { cx: best.cx, cy: best.cy, color: best.color, ts: now };
        }
        return best;
    }

    _collectColorCandidates(hsv, darkMask, hudMask, kernel, spec, w, h, s, now) {
        const rawMask = new cv.Mat();
        const masked = new cv.Mat();
        const closed = new cv.Mat();
        const out = [];

        try {
            if (!this._buildColorMask(hsv, spec.hsvRanges, rawMask)) {
                return out;
            }
            Cv2.BitwiseAnd(rawMask, hudMask, masked);
            Cv2.MorphologyEx(masked, closed, cv.MorphTypes.Close, kernel);

            const contours = Cv2.FindContoursAsArray(
                closed,
                cv.RetrievalModes.External,
                cv.ContourApproximationModes.ApproxSimple
            );

            const minDim = Math.max(11, Math.round(14 * s));
            const maxDim = Math.round(92 * s);
            const minArea = Math.max(60, Math.round(95 * s * s));
            const maxArea = Math.round(7200 * s * s);
            const nominalDim = 38 * s;
            const pad = Math.max(3, Math.round(5 * s));

            const cLen = getListCount(contours);
            for (let i = 0; i < cLen; i++) {
                const contour = contours[i];
                if (!contour || getListCount(contour) < 3) continue;

                const area = Cv2.ContourArea(contour);
                if (area < minArea || area > maxArea) continue;

                const box = getContourBbox(contour);
                if (box.w < minDim || box.h < minDim || box.w > maxDim || box.h > maxDim) continue;

                const aspect = box.w / box.h;
                if (aspect < 0.55 || aspect > 1.80) continue;

                const fill = area / (box.w * box.h);
                if (fill < spec.minFill || fill > 0.99) continue;

                const inner = clampRect(box.x, box.y, box.w, box.h, w, h);
                const outer = clampRect(box.x - pad, box.y - pad, box.w + pad * 2, box.h + pad * 2, w, h);
                const ringArea = outer.w * outer.h - inner.w * inner.h;
                if (ringArea <= 0) continue;

                const outerSub = new cv.Mat(darkMask, new cv.Rect(outer.x, outer.y, outer.w, outer.h));
                const innerSub = new cv.Mat(darkMask, new cv.Rect(inner.x, inner.y, inner.w, inner.h));
                let ringDark = 0;
                try {
                    ringDark = Cv2.CountNonZero(outerSub) - Cv2.CountNonZero(innerSub);
                } finally {
                    safeDispose(innerSub);
                    safeDispose(outerSub);
                }
                const darkRatio = ringDark / ringArea;
                if (darkRatio < spec.minDarkRatio) continue;

                const cx = box.x + box.w * 0.5;
                const cy = box.y + box.h * 0.5;
                const sizePenalty = Math.min(0.32, Math.abs(Math.max(box.w, box.h) - nominalDim) / (nominalDim * 2.5));
                let baseScore = 0.50 + Math.min(0.32, darkRatio * 0.60) + Math.min(0.18, fill * 0.22) - sizePenalty;

                // 黄/蓝标准任务标优先权重略高于其他辅色
                if (spec.id === "yellow") baseScore += 0.08;
                else if (spec.id === "blue") baseScore += 0.04;

                if (this.lastMarker && now - this.lastMarker.ts < 1800) {
                    const distPx = Math.hypot(cx - this.lastMarker.cx, cy - this.lastMarker.cy);
                    if (distPx < 150 * s) {
                        baseScore += 0.24 * (1 - distPx / (150 * s));
                    }
                }

                out.push({
                    spec,
                    x: box.x,
                    y: box.y,
                    w: box.w,
                    h: box.h,
                    cx,
                    cy,
                    darkRatio,
                    fill,
                    baseScore
                });
            }
        } finally {
            safeDispose(closed);
            safeDispose(masked);
            safeDispose(rawMask);
        }

        return out;
    }

    _fallbackTemplateSearch(region, w, h, s) {
        const search = clampRect(w * 0.06, h * 0.06, w * 0.80, h * 0.80, w, h);
        for (let si = 0; si < this.activeStyles.length; si++) {
            const spec = this.activeStyles[si];
            for (let ti = 0; ti < spec.templates.length; ti++) {
                const tInfo = spec.templates[ti];
                const tplMat = this.scaledTemplates[tInfo.key];
                if (!tplMat || search.w < tplMat.Cols || search.h < tplMat.Rows) continue;

                const ro = RecognitionObject.TemplateMatch(tplMat);
                ro.Threshold = tInfo.fallbackThreshold;
                ro.RegionOfInterest = new cv.Rect(search.x, search.y, search.w, search.h);
                const tm = region.Find(ro);
                if (!tm || tm.IsEmpty()) continue;

                const cx = tm.X + tm.Width * 0.5;
                const cy = tm.Y + tm.Height * 0.5;
                if ((cx < w * 0.24 && cy < h * 0.36) || (cx < w * 0.35 && cy > h * 0.50)) continue;
                if (cx > w * 0.79 && cy > h * 0.24) continue;

                const badgeDist = this.readMarkerDistanceBadge(region, { x: tm.X, y: tm.Y, w: tm.Width, h: tm.Height }, s);
                return {
                    color: spec.id,
                    styleLabel: `${tInfo.name}(模板兜底)`,
                    x: tm.X,
                    y: tm.Y,
                    w: tm.Width,
                    h: tm.Height,
                    cx,
                    cy,
                    darkRatio: 0,
                    fill: 0,
                    distance: badgeDist,
                    matchedTemplate: true,
                    score: badgeDist !== null ? 1.15 : 0.62
                };
            }
        }
        return null;
    }

    /**
     * 在小地图圆盘内查找任务标记（支持全颜色点标 + 任务区域光圈质心）
     */
    findMinimapMarkerAngle(region, uiInfo) {
        const w = region.Width;
        const h = region.Height;
        const s = h / 1080.0;

        let mmRect;
        if (w * 9 === h * 16 || !uiInfo) {
            mmRect = clampRect(62 * s, 19 * s, 212 * s, 212 * s, w, h);
        } else {
            const side = Math.round(210 * s);
            mmRect = clampRect(
                uiInfo.x + Math.round(uiInfo.w * 0.55),
                Math.max(0, uiInfo.y - Math.round(4 * s)),
                side,
                side,
                w,
                h
            );
        }
        if (mmRect.w < 60 || mmRect.h < 60) {
            return null;
        }

        const bgrWrap = this._toBgrMat(region.SrcMat);
        const sub = new cv.Mat(bgrWrap.mat, new cv.Rect(mmRect.x, mmRect.y, mmRect.w, mmRect.h));
        const hsv = new cv.Mat();
        const mask = new cv.Mat();

        let result = null;
        try {
            Cv2.CvtColor(sub, hsv, cv.ColorConversionCodes.BGR2HSV);
            const mcx = mmRect.w * 0.5;
            const mcy = mmRect.h * 0.5;
            const maxRadius = mmRect.w * 0.53;

            // 先找高饱和点状任务标（黄/蓝/紫优先，红/绿放最后）
            const minArea = Math.max(8, Math.round(14 * s * s));
            const maxArea = Math.round(520 * s * s);
            let best = null;

            for (let si = 0; si < this.activeStyles.length; si++) {
                const spec = this.activeStyles[si];
                if (!this._buildColorMask(hsv, spec.minimapRanges, mask)) continue;

                const contours = Cv2.FindContoursAsArray(
                    mask,
                    cv.RetrievalModes.External,
                    cv.ContourApproximationModes.ApproxSimple
                );
                const cLen = getListCount(contours);
                for (let i = 0; i < cLen; i++) {
                    const contour = contours[i];
                    if (!contour || getListCount(contour) < 3) continue;
                    const area = Cv2.ContourArea(contour);
                    if (area < minArea || area > maxArea) continue;

                    const box = getContourBbox(contour);
                    const px = box.x + box.w * 0.5;
                    const py = box.y + box.h * 0.5;
                    const dist = Math.hypot(px - mcx, py - mcy);
                    if (dist > maxRadius || dist < 6 * s) continue;

                    const aspect = box.w / box.h;
                    if (aspect < 0.48 || aspect > 2.1) continue;

                    const priorityBonus = spec.id === "yellow" ? 80 : (spec.id === "blue" ? 40 : (spec.id === "purple" ? 20 : 0));
                    const score = priorityBonus + area - Math.abs(box.w - box.h) * 2;
                    if (!best || score > best.score) {
                        const angle = Math.atan2(py - mcy, px - mcx) * 180 / Math.PI;
                        best = {
                            color: spec.id,
                            angle,
                            dist,
                            screenX: mmRect.x + px,
                            screenY: mmRect.y + py,
                            mmRect,
                            score
                        };
                    }
                }
            }

            // 没找到点状图标时，尝试找任务区域光圈（较大低饱和黄/蓝/紫圆环）
            if (!best) {
                const zoneMin = Math.round(520 * s * s);
                const zoneMax = Math.round(14000 * s * s);
                for (let si = 0; si < this.activeStyles.length; si++) {
                    const spec = this.activeStyles[si];
                    if (!spec.zoneRanges || spec.zoneRanges.length === 0) continue;
                    if (!this._buildColorMask(hsv, spec.zoneRanges, mask)) continue;

                    const contours = Cv2.FindContoursAsArray(
                        mask,
                        cv.RetrievalModes.External,
                        cv.ContourApproximationModes.ApproxSimple
                    );
                    const cLen = getListCount(contours);
                    for (let i = 0; i < cLen; i++) {
                        const contour = contours[i];
                        if (!contour || getListCount(contour) < 5) continue;
                        const area = Cv2.ContourArea(contour);
                        if (area < zoneMin || area > zoneMax) continue;

                        const box = getContourBbox(contour);
                        const px = box.x + box.w * 0.5;
                        const py = box.y + box.h * 0.5;
                        const dist = Math.hypot(px - mcx, py - mcy);
                        if (dist > maxRadius || dist < 10 * s) continue;

                        const angle = Math.atan2(py - mcy, px - mcx) * 180 / Math.PI;
                        if (!best || area > best.score) {
                            best = {
                                color: `${spec.id}-zone`,
                                angle,
                                dist,
                                screenX: mmRect.x + px,
                                screenY: mmRect.y + py,
                                mmRect,
                                score: area
                            };
                        }
                    }
                }
            }

            result = best;
        } finally {
            safeDispose(mask);
            safeDispose(hsv);
            safeDispose(sub);
            if (bgrWrap.owned) {
                safeDispose(bgrWrap.mat);
            }
        }
        return result;
    }

    /**
     * 安全获取小地图镜头朝向角度（非 16:9 或识别失败时返回 null）
     */
    getCameraAngleSafe(region) {
        if (region.Width * 9 !== region.Height * 16) {
            return null;
        }
        try {
            const angle = genshin.getCameraOrientation();
            if (Number.isFinite(angle)) {
                return angle;
            }
        } catch {
            // 小地图无特征时静默降级
        }
        return null;
    }

    computeAngleTurnDelta(currentCamAngle, targetMapAngle) {
        return -normalizeAngle(currentCamAngle - targetMapAngle);
    }

    /**
     * 检测右侧 F 交互提示（进入/对话/调查/开启等）
     */
    detectInteractPrompt(region) {
        const w = region.Width;
        const h = region.Height;
        this.ensureScaledAssets(w, h);
        const roi = clampRect(w * 0.52, h * 0.34, w * 0.25, h * 0.38, w, h);

        let fFound = false;
        if (this.scaledFKey && roi.w >= this.scaledFKey.Cols && roi.h >= this.scaledFKey.Rows) {
            const ro = RecognitionObject.TemplateMatch(this.scaledFKey);
            ro.Threshold = 0.72;
            ro.RegionOfInterest = new cv.Rect(roi.x, roi.y, roi.w, roi.h);
            const res = region.Find(ro);
            if (res && !res.IsEmpty()) {
                fFound = true;
            }
        }

        const ocrRo = RecognitionObject.Ocr(roi.x, roi.y, roi.w, roi.h);
        const list = region.FindMulti(ocrRo);
        const count = getListCount(list);
        for (let i = 0; i < count; i++) {
            const txt = String(list[i].Text || "").trim();
            if (!txt) continue;
            for (let k = 0; k < INTERACT_KEYWORDS.length; k++) {
                if (txt.indexOf(INTERACT_KEYWORDS[k]) !== -1) {
                    return { found: true, text: txt, hasFKey: fFound };
                }
            }
        }

        if (fFound) {
            return { found: true, text: "[F]", hasFKey: true };
        }
        return { found: false, text: "", hasFKey: false };
    }

    /**
     * 低开销帧变化度（用于辅助判断是否卡墙）
     */
    computeFrameMotion(region) {
        const small = new cv.Mat();
        const gray = new cv.Mat();
        const diff = new cv.Mat();
        const bin = new cv.Mat();
        try {
            const r = clampRect(region.Width * 0.26, region.Height * 0.20, region.Width * 0.48, region.Height * 0.56, region.Width, region.Height);
            const sub = new cv.Mat(region.SrcMat, new cv.Rect(r.x, r.y, r.w, r.h));
            try {
                Cv2.Resize(sub, small, new cv.Size(128, 72), 0, 0, cv.InterpolationFlags.Area);
            } finally {
                safeDispose(sub);
            }
            if (small.Channels() === 4) {
                Cv2.CvtColor(small, gray, cv.ColorConversionCodes.BGRA2GRAY);
            } else {
                Cv2.CvtColor(small, gray, cv.ColorConversionCodes.BGR2GRAY);
            }

            if (!this.prevSmallGray || this.prevSmallGray.Cols !== gray.Cols || this.prevSmallGray.Rows !== gray.Rows) {
                safeDispose(this.prevSmallGray);
                this.prevSmallGray = gray.Clone();
                return 1.0;
            }

            Cv2.Absdiff(this.prevSmallGray, gray, diff);
            Cv2.Threshold(diff, bin, 14, 255, cv.ThresholdTypes.Binary);
            const changed = Cv2.CountNonZero(bin);
            const total = gray.Cols * gray.Rows;

            safeDispose(this.prevSmallGray);
            this.prevSmallGray = gray.Clone();
            return total > 0 ? changed / total : 1.0;
        } finally {
            safeDispose(bin);
            safeDispose(diff);
            safeDispose(gray);
            safeDispose(small);
        }
    }

    // 保存完整导航帧（缩放至 <= 1280x720）供 Python 本地服务识别任务标与深度图（仅 127.0.0.1 本机读取）
    saveNavFrame(region, filename) {
        const w = region.Width;
        const h = region.Height;
        const scale = Math.min(1, 1280 / w, 720 / h);
        const bgr = this._toBgrMat(region.SrcMat);
        const out = scale < 0.99 ? new cv.Mat() : null;
        try {
            const target = out || bgr.mat;
            if (out) {
                Cv2.Resize(
                    bgr.mat,
                    out,
                    new cv.Size(Math.round(w * scale), Math.round(h * scale)),
                    0,
                    0,
                    cv.InterpolationFlags.Area
                );
            }
            const path = "python_service/runtime/" + filename;
            return file.WriteImageSync(path, target) && file.IsFile(path);
        } finally {
            safeDispose(out);
            if (bgr.owned) safeDispose(bgr.mat);
        }
    }

    // 仅导出中央视野，避开常见 HUD、聊天、队伍栏和底部 UID。
    saveRouteView(region, path) {
        const w = region.Width;
        const h = region.Height;
        const scale = Math.min(1, 960 / w, 540 / h);
        const bgr = this._toBgrMat(region.SrcMat);
        const small = new cv.Mat();
        try {
            const width = Math.round(w * scale);
            const height = Math.round(h * scale);
            Cv2.Resize(bgr.mat, small, new cv.Size(width, height), 0, 0, cv.InterpolationFlags.Area);
            const black = new cv.Scalar(0, 0, 0);
            for (const [x, y, dx, dy] of [
                [0, 0, .26, .39], [0, .54, .32, .46], [.77, 0, .23, 1], [0, .87, 1, .13]
            ]) {
                const r = clampRect(width * x, height * y, width * dx, height * dy, width, height);
                Cv2.Rectangle(small, new cv.Rect(r.x, r.y, r.w, r.h), black, -1);
            }
            return file.WriteImageSync(path, small) && file.IsFile(path);
        } finally {
            safeDispose(small);
            if (bgr.owned) safeDispose(bgr.mat);
        }
    }

    resetMotionBaseline() {
        safeDispose(this.prevSmallGray);
        this.prevSmallGray = null;
    }

    drawOverlay(region, worldMarker, minimapMarker, pathPoints = null) {
        if (!this.config.drawDebug) return;
        try {
            if (worldMarker && this.debugPenTarget) {
                region.DrawRect(worldMarker.x, worldMarker.y, worldMarker.w, worldMarker.h, "AutoQuestNav_Target", this.debugPenTarget);
            } else if (region.DrawingBoard) {
                region.DrawingBoard.Clear("AutoQuestNav_Target");
            }
            if (minimapMarker && this.debugPenMinimap) {
                const sz = 14;
                region.DrawRect(
                    Math.round(minimapMarker.screenX - sz / 2),
                    Math.round(minimapMarker.screenY - sz / 2),
                    sz,
                    sz,
                    "AutoQuestNav_Minimap",
                    this.debugPenMinimap
                );
            } else if (region.DrawingBoard) {
                region.DrawingBoard.Clear("AutoQuestNav_Minimap");
            }
            // 绘制 Python A* 规划航线的前瞻线段
            if (pathPoints && pathPoints.length >= 2 && this.debugPenPath) {
                const w = region.Width;
                const h = region.Height;
                const last = pathPoints.length - 1;
                const pStart = pathPoints[0];
                const pMid = pathPoints[Math.floor(last * 0.45)];
                const pEnd = pathPoints[last];
                region.DrawLine(
                    Math.round(pStart[0] * w), Math.round(pStart[1] * h),
                    Math.round(pMid[0] * w), Math.round(pMid[1] * h),
                    "AutoQuestNav_Path1", this.debugPenPath
                );
                region.DrawLine(
                    Math.round(pMid[0] * w), Math.round(pMid[1] * h),
                    Math.round(pEnd[0] * w), Math.round(pEnd[1] * h),
                    "AutoQuestNav_Path2", this.debugPenPath
                );
            } else if (region.DrawingBoard) {
                region.DrawingBoard.Clear("AutoQuestNav_Path1");
                region.DrawingBoard.Clear("AutoQuestNav_Path2");
            }
        } catch {
            // 忽略遮罩绘图异常
        }
    }

    clearOverlay(region) {
        try {
            if (region && region.DrawingBoard) {
                region.DrawingBoard.Clear("AutoQuestNav_Target");
                region.DrawingBoard.Clear("AutoQuestNav_Minimap");
                region.DrawingBoard.Clear("AutoQuestNav_Path1");
                region.DrawingBoard.Clear("AutoQuestNav_Path2");
            }
        } catch {
            // 忽略
        }
    }

    dispose() {
        safeDispose(this.rawPaimon);
        safeDispose(this.rawInDomain);
        safeDispose(this.rawDisabledUi);
        safeDispose(this.rawFKey);
        safeDispose(this.scaledPaimon);
        safeDispose(this.scaledInDomain);
        safeDispose(this.scaledDisabledUi);
        safeDispose(this.scaledFKey);

        const rawKeys = Object.keys(this.rawTemplates);
        for (let i = 0; i < rawKeys.length; i++) {
            safeDispose(this.rawTemplates[rawKeys[i]]);
        }
        const scaledKeys = Object.keys(this.scaledTemplates);
        for (let i = 0; i < scaledKeys.length; i++) {
            safeDispose(this.scaledTemplates[scaledKeys[i]]);
        }

        safeDispose(this.hudMaskCache);
        safeDispose(this.prevSmallGray);
        safeDispose(this.debugPenTarget);
        safeDispose(this.debugPenMinimap);
        safeDispose(this.debugPenPath);
    }
}
