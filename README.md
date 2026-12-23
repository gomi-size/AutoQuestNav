# 过剧情自动寻路（AutoQuestNav v2.0.0）

**JavaScript (BetterGI) + Python 本地 AI 服务（`127.0.0.1:8765`）** 架构：
* **BetterGI 端**：负责截图、主界面/秘境识别、任务栏 OCR、`AutoSkip` 自动剧情联动、键鼠执行与 1 米按 `F` 交互。
* **Python 端**（独立于 `python_service\.venv\`，不影响 Windows 系统与现有 Anaconda）：
  * **前台/鼠标接管保护**（`/guard/status`）：纯内存管道驱动 `GameFocus.cs`，消除旧版 `control.json` 文件锁冲突。
  * **OpenCV 全类型任务标识别**（黄/蓝/紫/红/绿 + 菱形/双层尖刺菱形/门入口/蓝菱形模板 + 小地图点标与区域光圈）。
  * **Depth Anything V2 Small ONNX**（优先 RTX 4050 **DirectML** 加速，无需安装 CUDA Toolkit）→ 相对深度障碍/落差代价图 → **2D A\* 局部避障路径规划**。
  * **YOLO 自定义模型预留接口**（`python_service/models/genshin_yolo.onnx`，后续自标原神门/电梯/机关模型放进去即自动加载）。
  * **可选 LLM/搜索兜底**（`/advise`）：自动复用 `src/relay/config.local.json`（不复制密钥）。

---

## 启动步骤（不影响系统）

### 1. 开启 BetterGI HTTP 权限（只需一次）
* 打开 BetterGI → **调度器 → 通用设置** → 启用 **「JS HTTP 权限」**。
* [manifest.json](file:///E:/BetterGI/User/JsScript/AutoQuestNav/manifest.json) 已配置 `"http_allowed_urls": ["http://127.0.0.1:8765/*"]`。

### 2. 启动 Python 本地服务
在 PowerShell 运行：
```powershell
powershell -ExecutionPolicy Bypass -File "E:\BetterGI\User\JsScript\AutoQuestNav\python_service\start.ps1"
```
看到 `[AutoQuestNav-Py] 启动完成 | Depth=OK(...)` 后保持该窗口打开。

### 3. 运行 BetterGI 脚本
启动原神，在 BetterGI 调度器运行 **`过剧情自动寻路`**。
* **按 `F10`**：随时手动暂停/恢复。
* **动鼠标 / 切出原神窗口**：自动暂停，切回且鼠标静止 3 秒后自动恢复。
* **靠近任务点 `1m`**：自动停步并调用键盘 **`F`**。

> 如需切回旧版纯 JS + Node 模式：在脚本设置里把「寻路后端模式」改为「仅本地 JS 寻路」，仍可使用 `src/relay/bridge.mjs`（已完整保留作为备份）。
