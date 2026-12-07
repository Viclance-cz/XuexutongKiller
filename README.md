# Viclance的无敌学习助手 (Viclance Learning Assistant)

> [简体中文](./README.md) | [English](./README.en.md)

基于 **Chrome / Edge Manifest V3** 的全自动课程学习辅助扩展，面向 **超星学习通 (`*.chaoxing.com`)** 与 **U校园 (`*.unipus.cn`)**，提供六态 FSM 调度、多课程标签页并发托管（最多 5 个）、学习通多视频顺序播放、视频内弹题自动解答与跳过、离线加密字体解密、双模态视觉自愈等能力。

---

## 核心特性

- **六态有限状态机（FSM）与防跳过保护**  
  `IDLE → NAVIGATING → VIDEO_PLAYING / QUIZ_SOLVING → RECOVERING → COMPLETED`。  
  弱网加载等待（`15s` iframe/字体/图片就绪检测）、同页多任务点逐项完成判定、非学习页/SSO 登录页自动待命，且重试超限时**安全停机而不跳过未完成任务点**。
- **多课程标签页并发托管（最多 5 个）**  
  支持在多个浏览器标签页同时开启多门学习通 / U校园课程并行托管（并发上限 `MAX_CONCURRENT_TABS = 5`）。后台自动开启 `autoDiscardable: false` 防浏览器休眠冻结，侧边栏/弹窗提供**「多课程并行队列」**面板，支持一键全部启动/停止、单页独立启停与快速切页，互不干扰、不乱跳。
- **学习通双/多视频顺序托管 & 视频内弹题自动应对**  
  - 同章节页面存在两个或多个视频时，严格按 DOM 从上到下的槽位顺序逐个静音播放，独立隔离各任务点完成徽章并自动暂停其他视频，杜绝跳过第一个视频或状态混淆。
  - 播放过程中若弹出**视频内选择题（`.ans-videoquiz`）**，优先调用 AI 模型作答并自动点击恢复播放；若 AI 未通过则自动触发确定性选项轮询重试（无扣分惩罚），仍无法通过时自动安全跳过该视频以免卡死。
- **双通道 AI 答题 + 7,027 字离线解密 + 视觉兜底 + 本地缓存**  
  - 常规题目走高速纯文本通道（DeepSeek / Gemini / GLM / 自定义 OpenAI 兼容端点）。
  - 检测到学习通 `.font-cxsecret` 加密字体时，优先通过内置 **FRB2 离线字形特征表（7,027 字）** 毫秒级本地解密并直走纯文本通道秒答；遇生僻字或低置信度字符时无缝回退视觉模型截图识图；无可用视觉通道时强制进入「只填不交」安全模式防止乱码误提交。
  - U校园音视频配套练习题自动按题型随机生成合规作答，评论/讨论区页面自动跳过，支持自动关闭「我知道了」弹窗与视频最高倍速。
  - 原生支持火山方舟 `/api/v3/responses` 与思考禁用参数（`thinking: { type: 'disabled' }`）、敏感词/空 JSON 极简协议自动重试、测验提交服务端确认，以及 **500 题本地缓存**。
- **双模态 DOM 蒸馏与动态选择器热修复**  
  精简生成带 `[xczId]` 锚点的视口 DOM 骨架配合页面截图进行异常诊断，并支持动态选择器热修复与一键重置。

---

## 快速安装与使用

1. **下载发布包（推荐普通用户）**  
   前往本仓库 **Releases** 下载 `viclance-learning-assistant-v0.1.0.zip` 并解压到本地常驻文件夹（确保目录内直接包含 `manifest.json`）。  
   打开 `edge://extensions/` 或 `chrome://extensions/` → 开启「开发人员模式」→「加载解压缩的扩展」选择解压目录即可。
2. **详细操作手册**  
   请参阅 [**操作手册 (`USER_GUIDE.md`)**](./USER_GUIDE.md)，包含模型预设配置、多标签页并发托管、安全开关说明、升级步骤及日志排查方法。

---

## 本地开发与构建

本仓库使用 [Bun](https://bun.sh/)、Vite 7、`@crxjs/vite-plugin` 与 TailwindCSS v4 构建：

```bash
# 安装依赖
bun install

# 运行单元测试
bun test

# TypeScript 类型检查
bun run typecheck

# 生产构建（输出到 dist/）
bun run build

# 构建并生成可分发扩展压缩包（输出到 release/viclance-learning-assistant-v0.1.0.zip）
bun run pack
```

---

## 目录结构

```text
├── manifest.config.ts          # MV3 清单与权限配置
├── vite.config.ts              # Vite + CRXJS（含 MAIN 世界独立 IIFE 脚本构建）
├── scripts/
│   ├── gen-icons.ts            # 扩展图标生成脚本
│   └── pack.ts                 # 一键构建与压缩打包脚本
├── src/
│   ├── types/contracts.ts      # 全局接口、消息协议与 FSM 类型契约
│   ├── adapters/               # 平台适配器（学习通 / 视频内弹题 / U校园）
│   ├── background/             # Service Worker、多标签页并发调度与 LLM 安全代理
│   ├── content/                # FSM 引擎、AI 解题、双模态自愈与消息桥接
│   ├── inject/                 # MAIN 世界防切屏/防失焦检测注入
│   ├── ui/                     # Popup & SidePanel 控制台界面
│   └── utils/                  # 离线字体解密、DOM 蒸馏、平台 URL 识别、题库缓存、日志与存储
├── tests/                      # Bun 单元测试套件
├── README.en.md                # English Documentation
└── USER_GUIDE.md               # 中文详细操作手册
```

---

## 隐私与安全声明

- 所有 API Key 均仅保存于浏览器本地 `chrome.storage.local`，由扩展 Service Worker 直连用户在设置中指定的模型端点，绝不经过第三方未知服务器；导出日志已自动屏蔽密钥信息；非当前激活标签页禁止截屏。
- 本项目仅用于浏览器自动化、大模型多模态 DOM 解析与辅助学习技术研究，请遵守所在平台的使用规范。
