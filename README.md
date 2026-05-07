# PageWeaver

> 把当前网页正文 + 多轮对话 + 历史 session 编织成一个完整的"阅读 + 思考"上下文。

一个 Chrome 浏览器扩展（Manifest V3）。**读取当前网页 → 在侧边栏与 AI 对话**，通过 [OpenRouter](https://openrouter.ai) 接入 DeepSeek / Claude / GPT-4o / Gemini / Qwen / Llama 等数百种模型。

## ✨ 核心特性

### 阅读层
- **结构化提取**：DOM 直转 Markdown，保留原页面的标题层级、列表、代码块、表格、链接——模型拿到的是结构化输入而不是一坨纯文本
- **登录态原生支持**：脚本注入用户当前的页面上下文，自动继承 Cookie / Session / DOM，登录后才能看到的内容也能读
- **自动滚动加载**：处理懒加载 / 无限滚动页面，连续 2 次 `scrollHeight` 不变才停（最多 30 次防死循环）
- **页面锁定**：一旦绑定到某个页面，切换标签**不会自动迁移**——保护对话上下文不被覆盖；要分析新页面需显式点 ＋ 新会话

### 对话层
- **多 session 持久化**：每段对话独立保存（`chrome.storage.local`），含完整历史 + 页面快照；侧边栏关闭重开自动恢复
- **历史抽屉**：📋 查看所有过往会话，点击切换；自动按更新时间倒序，标题自首条用户消息生成
- **流式输出**：SSE 流式渲染，边生成边显示
- **思考过程展示**：模型若返回 reasoning 字段，渲染为可折叠的 `<details>` 区块，流式中默认展开、完成后自动折叠
- **联网检索**：通过 OpenRouter `web` 插件，模型可在页面信息不足时自动联网补充（开关控制）
- **Markdown 渲染**：marked + DOMPurify，支持 GFM 语法

### 成本层
- **Prefix 缓存优化**：保持请求前缀稳定让 provider 自动命中（DeepSeek/OpenAI/Gemini）；Anthropic 显式 `cache_control: ephemeral` 标记
- **Provider 路由钉死**：DeepSeek 模型 `provider.order: ['DeepSeek']` 优先走官方上游避免路由漂移
- **历史窗口化**：单次请求最多保留 12 条历史（约 6 轮）
- **正文压缩**：行尾空白、连续空行、连续空格三层压缩，省 5-12% token
- **用量透明化**：每条 AI 回复底下显示 `📊 输入 N (缓存命中 M) · 输出 K`，让缓存效果**看得见**
- **截断检测**：`finish_reason === 'length'` 时弹黄色告警条，提示用户让模型续写

### 数据层
- **导出 / 导入 JSON**：📋 抽屉里的 📤 / 📥 按钮，全量备份与恢复，跨设备只需把 JSON 丢进任意云盘文件夹

## 📦 安装

1. `git clone` 本仓库到任意位置
2. 打开 Chrome → `chrome://extensions/`
3. 右上角开 **开发者模式**
4. 点 **加载已解压的扩展程序** → 选本仓库目录
5. 首次安装会弹出设置页，填：
   - **OpenRouter API Key**：在 https://openrouter.ai/keys 创建
   - **模型 ID**：默认 `deepseek/deepseek-v4-flash`，可改其它
6. 保存即用

## 🚀 使用

侧边栏顶部按钮：

| 按钮 | 含义 |
|------|------|
| 📋 | 历史会话抽屉 |
| ＋ | 新会话（自动绑定到当前活动标签页） |
| ↻ | 重新读取当前会话绑定的页面 |
| 🗑 | 删除当前会话 |
| ⚙ | 设置（API Key / 模型 / Prompt / Temperature） |

输入框上方开关：

- **附带页面内容**：是否把当前 pageSnapshot 作为 system 上下文发给模型
- **自动滚动加载**：抓取前是否触发自动滚到底
- **🌐 联网**：允许模型在必要时联网检索（信息不足、需要最新数据等）

## 🏗 架构

```
pageweaver/
├── manifest.json       # 扩展配置（Manifest V3，Service Worker + Side Panel）
├── background.js       # Service Worker：消息路由 + scripting.executeScript 注入
│                         + DOM 自动滚动 + DOM→Markdown 提取
├── sidepanel.html      # 侧边栏 UI
├── sidepanel.css       # 样式（消息气泡、思考折叠区、历史抽屉、用量行）
├── sidepanel.js        # 主逻辑（约 800 行）：
│                         · session CRUD（chrome.storage.local）
│                         · OpenRouter SSE 流式调用 + reasoning 解析
│                         · 缓存策略（provider 路由 / cache_control / 历史窗口）
│                         · 导入/导出 JSON
│                         · Markdown 渲染（marked + DOMPurify）
├── marked.min.js       # Markdown 解析（本地依赖）
├── purify.min.js       # XSS 防护（本地依赖）
├── options.html        # 设置页
├── options.js          # 设置逻辑
├── icons/              # 16/48/128 三档图标
└── devlog/             # 设计文档与决策记录
```

## 🧪 已知限制

| 场景 | 状态 |
|------|------|
| 静态页面 / 普通博客 / Wikipedia | ✅ 完美 |
| 普通无限滚动（Twitter 时间线、电商列表） | ✅ |
| 飞书 / Notion 等内层滚动容器 | ⚠️ 部分（外层 window 滚不到内容；待修） |
| 飞书 / Notion 超长文档（虚拟滚动） | ❌ 看不见的部分被卸载出 DOM |
| Google Docs（canvas 渲染） | ❌ 内容根本不在 DOM 里 |
| PDF 浏览器内嵌查看器 | ❌ |
| 付费墙 / iframe 跨域 / Shadow DOM 关闭模式 | ❌ |

## 🔐 隐私

- API Key 保存在 `chrome.storage.sync`（仅本机 + 你的 Google 账号同步），扩展不上传任何第三方
- 当前页面正文与对话内容**仅在你主动发送时**经 OpenRouter 转发到所选模型 provider
- 历史 sessions 保存在 `chrome.storage.local`，不离开本机（除非你手动 📤 导出）

## 🛠 后续可做

- [ ] 通用化自动滚动：检测最大可滚动内层容器，修飞书 / Notion / Linear 等 SPA
- [ ] 增量捕获：边滚边记录，对抗虚拟滚动
- [ ] Shadow DOM 穿透
- [ ] File System Access API 选本地云同步文件夹，零配置自动同步
- [ ] OAuth Drive 同步（需上 Web Store 后过 OAuth 验证）

## 📜 License

MIT
