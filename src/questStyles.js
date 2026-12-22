/**
 * 原神全类型任务标记样式定义表（3D 视口 + 小地图共用）
 *
 * 覆盖样式：
 * - 黄色/金色：魔神任务、传说任务、邀约事件、通用追踪标（菱形 / 双层四角尖刺菱形 / 门与秘境入口 / 感叹号 / 放大镜 / 气泡 / 双剑 / 机关 / 屏幕边缘方向箭头）
 * - 蓝色/青蓝：世界任务、功能解锁任务
 * - 紫色/洋红：每日委托、特殊紫色任务标
 * - 红色/绯红：纳塔部族纪闻、声望讨伐等红色目标标记（默认开启严格校验：需下方出现 xxm 距离标签，防止误追普通红血条）
 * - 绿色/翠绿：限时活动、机关或联机特殊目标标记（默认开启严格校验：需下方出现 xxm 距离标签，防止误追草地/树木）
 */

export const QUEST_STYLE_SPECS = [
    {
        id: "yellow",
        label: "黄色(魔神/传说/邀约/通用)",
        hsvRanges: [
            { lower: [17, 145, 175], upper: [34, 255, 255] }
        ],
        minimapRanges: [
            { lower: [17, 130, 165], upper: [34, 255, 255] }
        ],
        zoneRanges: [
            { lower: [17, 55, 140], upper: [34, 175, 255] }
        ],
        minDarkRatio: 0.18,
        minFill: 0.20,
        requireDistanceBadge: false,
        templates: [
            { key: "yellowTrack", threshold: 0.65, fallbackThreshold: 0.72, name: "官方金色菱形" },
            { key: "yellowDiamond", threshold: 0.66, fallbackThreshold: 0.74, name: "实机双层金色菱形" },
            { key: "yellowDoor", threshold: 0.64, fallbackThreshold: 0.74, name: "金色门/秘境入口" }
        ]
    },
    {
        id: "blue",
        label: "蓝色(世界任务/功能解锁)",
        hsvRanges: [
            { lower: [88, 95, 185], upper: [109, 255, 255] }
        ],
        minimapRanges: [
            { lower: [88, 110, 180], upper: [109, 255, 255] }
        ],
        zoneRanges: [
            { lower: [88, 50, 145], upper: [109, 170, 255] }
        ],
        // 天空与水面常见蓝色，要求更高深色描边比或模板/距离标签命中
        minDarkRatio: 0.34,
        minFill: 0.22,
        requireDistanceBadge: false,
        requireBadgeOrTemplateIfLowDark: 0.46,
        templates: [
            { key: "blueTrack", threshold: 0.60, fallbackThreshold: 0.74, name: "官方蓝色菱形" }
        ]
    },
    {
        id: "purple",
        label: "紫色(每日委托/特殊任务)",
        hsvRanges: [
            { lower: [130, 105, 165], upper: [162, 255, 255] }
        ],
        minimapRanges: [
            { lower: [130, 115, 165], upper: [162, 255, 255] }
        ],
        zoneRanges: [
            { lower: [130, 55, 140], upper: [162, 165, 255] }
        ],
        minDarkRatio: 0.28,
        minFill: 0.22,
        // 避免雷元素特效/紫衣 NPC 误判：要求强深色描边或距离标签确认
        requireDistanceBadge: false,
        requireBadgeOrTemplateIfLowDark: 0.42,
        templates: []
    },
    {
        id: "red",
        label: "红色(部族纪闻/讨伐目标)",
        // OpenCV H 在红色处跨 0/179 两端
        hsvRanges: [
            { lower: [0, 155, 180], upper: [8, 255, 255] },
            { lower: [170, 155, 180], upper: [179, 255, 255] }
        ],
        minimapRanges: [
            { lower: [0, 150, 170], upper: [8, 255, 255] },
            { lower: [170, 150, 170], upper: [179, 255, 255] }
        ],
        zoneRanges: [],
        minDarkRatio: 0.30,
        minFill: 0.22,
        // 严防误追普通红血条与火光：要求图标下方识别到 xxm 距离文字
        requireDistanceBadge: true,
        templates: []
    },
    {
        id: "green",
        label: "绿色(限时活动/特殊机关)",
        hsvRanges: [
            { lower: [52, 115, 165], upper: [84, 255, 255] }
        ],
        minimapRanges: [
            { lower: [52, 120, 165], upper: [84, 255, 255] }
        ],
        zoneRanges: [],
        minDarkRatio: 0.30,
        minFill: 0.22,
        // 严防误追植被草地：要求图标下方识别到 xxm 距离文字
        requireDistanceBadge: true,
        templates: []
    }
];

export const QUEST_TEMPLATE_FILES = {
    yellowTrack: "Assets/yellow_track_point_28x.png",
    yellowDiamond: "Assets/yellow_diamond_42x.png",
    yellowDoor: "Assets/yellow_door_icon.png",
    blueTrack: "Assets/blue_track_point_28x.png"
};

export function selectQuestStyles(modeStr) {
    const mode = String(modeStr || "");
    if (mode.indexOf("仅黄色") !== -1) {
        return ["yellow"];
    }
    if (mode.indexOf("仅蓝色") !== -1) {
        return ["blue"];
    }
    if (mode.indexOf("仅紫色") !== -1) {
        return ["purple"];
    }
    if (mode.indexOf("常规") !== -1) {
        return ["yellow", "blue", "purple"];
    }
    return ["yellow", "blue", "purple", "red", "green"];
}
