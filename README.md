# 智慧树 · 课程自动连播（Chrome 扩展）

课程视频播放完毕后自动切换到下一节并开始播放，附带倍速与**挂机守护**。适用于 `hike-teaching-center.polymas.com`（智慧树 AI 教学中心）学生端学习页。

当前版本：**v0.5.0**

## 安装 / 更新

首次安装（一次性，约 30 秒）：

1. Chrome 地址栏打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选择下载后解压出来的本仓库文件夹
4. 打开课程播放页，右下角会出现状态条「自动连播 · 开」

更新代码后：回到 `chrome://extensions/` 点该扩展的**刷新按钮**（↻），然后**刷新课程页**（F5）——`background.js` / `manifest.json` 改了必须刷新扩展，`content.js` 改了必须刷新页面。面板第一行显示版本号，可用来确认新版本已生效。

## 用法

- 右下角状态条：点击打开**诊断面板**；`Shift + 点击` 快速开关自动连播。
- 面板可调：总开关、**挂机守护**、播完后等待秒数、**播放倍速（0.75×–6×）**、状态条显隐。
- 面板下方是**事件日志**（最近 12 条，带时间戳）：断连时先看这里。日志同时写进 `chrome.storage.local`（键名 `hike_logs_host` / `hike_logs_player`），刷新后仍在；点扩展图标 →「复制最近事件日志」可整段复制。
- 面板按钮：「测试：跳过本节」立刻触发切换；「重载当前视频」排查播放器报错；「立即续播」手动触发强制续播。

## v0.5 针对「挂机一段时间就被暂停」做了什么

v0.4 的做法是「叫它播」（`video.play()`），但平台播放器有自己的状态机、未必理会；而且一旦浏览器音频管线出错（本机历史上出现过 `AUDIO_RENDERER_ERROR`），`play()` 根本无法恢复。v0.5 改成**三级复位阶梯**，每一级都留日志：

| 级别 | 动作 | 成功时的日志 |
|---|---|---|
| 1 | 点播放器自己的播放按钮（`.media-preview__center-play` / `.media-preview__control--play` 等） | `resume-click` → `resume-ok click` |
| 2 | 直接 `video.play()`；被拦就静音后重试 | `resume-ok play` / `play-muted-ok` |
| 3 | 检测到 `error` 或元数据丢失 → **先静音** `video.load()` 重建管线再播 | `audio-fallback` → `resume-reload` → `resume-ok reload` |

配套的几件事：

- **看门狗不再被错误码挡住**：以前 `errorCode` 非空就直接放弃，现在照样尝试复位。
- **静音兜底**：音频设备/管线异常时改为静音播放（挂机时听不听无所谓），4 秒后尝试把声音放回来；一放声音又停就继续静音并记 `stay-muted`。
- **触发条件放宽**：播放器帧「暂停持续超过 15 秒、且 8 秒内没有真实用户操作」就会救，不再只依赖 `pause` 事件。
- **屏幕常亮**：宿主帧申请 `navigator.wakeLock('screen')`，避免挂机时系统休眠打断播放（日志 `wakelock`）。
- **生命周期日志**：`visibilitychange` / `freeze` / `resume` / `pagehide` / `pageshow` / `online` / `offline` 全部记一条，切后台或睡眠醒来发生了什么一眼可见。
- **防死循环**：1 分钟内复位超过 20 次就停 60 秒（`resume-loop`），避免平台反复暂停导致疯狂刷点击。
- **后台也跑**：`chrome.alarms` 每分钟叫醒一次（`HIKE_TICK`），绕开后台标签页定时器节流。

判断「用户自己暂停」还是「被暂停」的核心：内容脚本只把 `isTrusted === true` 的指针/键盘事件记为真实操作，程序化点击不算；5 秒内有过真实操作就尊重用户的暂停，不自动续播。

## 关于倍速与「进度检测」

- 倍速通过给 `<video>` 设置 `playbackRate` 实现，**不跳帧、不改播放位置**，视频仍会从头播放到 100%。
- 若平台按「播放位置到达片尾」记完成，倍速不影响完成状态。
- 若平台按**实际经过时间**累计学时（心跳式上报），倍速会让学时按比例缩短，可能出现「时长不足」。
- 判断依据：面板勾选「抓接口日志（排障用，需刷新）」→ 播放一会儿 →「复制诊断报告」里的 `progressNet` 字段。

## 出问题时（怎么给作者反馈）

1. 断连当场**别刷新页面**，点右下角状态条开面板；若已经刷新过，就点扩展图标 →「复制最近事件日志」（日志已持久化，刷新不丢）。
2. 看「事件日志」最后几条，常见几种：
   - `player-paused` + `resume-click/resume-reload` 反复 → 视频被反复暂停，看 `audio-fallback` / `stay-muted` 是否出现（音频设备问题）
   - `resume-loop` → 复位过于频繁，平台在反复暂停
   - `switch-timeout` → 目录点击无效或播放器没响应
   - `play-rejected` → 自动播放被拦，`play-muted-ok` 说明静音兜底生效
   - `life-freeze` / `life-resume` / `visibility hidden` → 系统睡眠或切后台导致的中断
3. 点「复制诊断报告」或工具栏弹窗里的「复制最近事件日志」，把剪贴板内容发回来（含 `logs`、`playerLogs`、`switchPlan`、`playerInfo`、`net`）。

## 实现要点

- 双 frame 架构：目录在 `hike-teaching-center.polymas.com`（宿主帧），播放器在 `polymas.com` 的 iframe（播放器帧），跨域无法互访 DOM，全部消息经 `background.js` 按 tab 广播。
- 主播放器识别：可见、面积最大、排除「循环 + 静音 + 小尺寸」背景视频，`duration > 5` 加权。
- 「下一节」优先级：① 文本为「下一节/下一课/下一个/next」的可点击元素 → ② `el-tree` 里 `.is-current` 节点的同级下一个（跨章节时逐级往上找父节点的下一个兄弟）→ ③ 旧的 `.study_resource` 列表 → ④ 通用目录兄弟项。
- 点目录项时派发完整指针序列（pointerover→mousedown→mouseup→click），模拟真实点击。
- 播放被拦 → 静音重试 → 播起来 1.5s 后把声音放回来。

## 参与

欢迎 Issue / PR。改动 `content.js` 里的事件日志文案时，顺手在上一节补一句对应含义——排查问题基本全靠这些日志。

## 免责声明

本项目仅供个人学习与技术研究，请遵守所在平台的使用条款与学校相关规定；因使用本扩展产生的任何后果由使用者自负。

## 许可证

[MIT](LICENSE) © 2026 风谷长青（[wsxty888-oss](https://github.com/wsxty888-oss)）