# Viclance的无敌学习助手 (Viclance Learning Assistant)

> 基于 Chrome/Edge Manifest V3 的课程学习辅助扩展，面向 **超星学习通 (`*.chaoxing.com`)** 与 **U校园 (`*.unipus.cn`)**，提供全自动 FSM 任务调度、视频学习、加密字体多模态测验答题及双模态自愈恢复能力。

---

## 核心特性

- **六态有限状态机（FSM）与防跳过保护**  
  `IDLE → NAVIGATING → VIDEO_PLAYING / QUIZ_SOLVING → RECOVERING → COMPLETED`。  
  弱网加载等待（`15s` iframe/字体/图片就绪检测）、同页多任务点逐项完成判定、非学习页自动待命，且重试超限时**安全停机而不跳过未完成任务点**。
- **实时视频托管、学习通安全倍速与 U校园自动最高倍速**  
  自动静音启动播放、侧边栏实时同步视频进度条与剩余时长；学习通默认 1x 最安全并支持原生安全倍速；U校园自动调节至当前播放器最高可用倍速。
- **双通道 AI 答题 + 加密字体视觉识图 + 音视频配套随机直答 + 本地缓存**  
  - 常规题目走高速纯文本通道（DeepSeek / Gemini / GLM / 自定义 OpenAI 兼容端点）。
  - 检测到学习通 `.font-cxsecret` 加密字体时，优先通过内置 **FRB2 离线字形特征表（7,027 字）** 毫秒级本地解密并直走纯文本通道秒答；若遇生僻字或低置信度字符，自动无缝回退视觉模型截图识图；无可用视觉通道时强制进入「只填不交」安全模式防止乱码误提交。
  - U校园音视频配套练习题自动按题型随机生成合规作答，评论/讨论区页面自动跳过，并支持自动关闭「我知道了」提示弹窗。
  - 原生支持火山方舟 `/api/v3/responses` 与思考禁用参数（`thinking: { type: 'disabled' }`）、敏感词/空 JSON 极简协议自动重试、测验提交状态服务端确认、以及 **500 题本地存储缓存**。
- **双模态 DOM 蒸馏与动态选择器热修复**  
  精简生成带 `[xczId]` 锚点的视口 DOM 骨架配合页面截图进行异常诊断与热修复持久化。

---

## 快速安装与使用

1. **直接下载发布包（推荐普通用户）**  
   前往本仓库 **Releases** 下载 `viclance-learning-assistant-v0.1.0.zip` 并解压到本地常驻文件夹（确保目录内直接包含 `manifest.json`）。  
   打开 `edge://extensions/` 或 `chrome://extensions/` → 开启「开发人员模式」→「加载解压缩的扩展」选择解压目录即可。
2. **详细图文/分步使用手册**  
   请参阅项目内的 [**操作手册 (`USER_GUIDE.md`)**](./USER_GUIDE.md)，包含模型预设配置、安全开关说明、升级步骤及日志排查方法。

---

## 本地开发与构建

本仓库使用 [Bun](https://bun.sh/)、Vite 7、`@crxjs/vite-plugin` 与 TailwindCSS v4 构建：

```bash
# 安装依赖
bun install

# 运行单元测试（37 个用例）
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
│   ├── adapters/               # 平台适配器（学习通 / U校园）
│   ├── background/             # Service Worker 与 LLM 安全代理
│   ├── content/                # FSM 引擎、AI 解题、双模态自愈与消息桥接
│   ├── inject/                 # MAIN 世界防检测注入
│   ├── ui/                     # Popup & SidePanel 控制台界面
│   └── utils/                  # DOM 蒸馏、拟人化操作、题库缓存、日志与存储
├── tests/                      # Bun 单元测试套件
└── USER_GUIDE.md               # 用户详细操作手册
```

---

## 隐私与声明

- 所有 API Key 均仅保存于用户浏览器的 `chrome.storage.local`，不会上传或经过任何第三方未知服务器；导出日志已屏蔽密钥信息。
- 本项目仅用于浏览器自动化、大模型多模态 DOM 解析与辅助学习技术研究，请遵守所在平台的使用规范。
