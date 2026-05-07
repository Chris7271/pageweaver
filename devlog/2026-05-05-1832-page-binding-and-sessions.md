# 页面绑定 + 多会话历史

## 一、问题与背景

当前实现存在两个不符合用户使用直觉的问题：

### 1. 侧边栏会跟随活动标签自动重抓页面

`sidepanel.js` 的 `bindEvents()` 中：

```js
chrome.tabs.onActivated.addListener(() => fetchCurrentPage(false).catch(() => {}));
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
  if (info.status === 'complete' && tab.active) {
    fetchCurrentPage(false).catch(() => {});
  }
});
```

后果：用户在 A 页面跟 AI 讨论到一半，切到 B 页面查资料，侧边栏的 `pageCtx` 立刻被 B 覆盖；后续追问时 `buildMessagesForAPI` 取到的就是 B 的内容，对话语义错乱。用户的诉求是**侧边栏一旦开始分析某页面，就锁定到那个页面**，不要自动迁移。

### 2. 没有 session 概念，对话只能存在于内存

- `history` 只是一个 JS 数组，刷新侧边栏 / 关闭 Chrome / 切换会话主题就丢。
- 「🗑 清空对话」按钮直接销毁，没有保留。
- 用户希望以"多轮对话"为粒度归档：每个 session 有标题、有所属页面、可随时回看。

## 二、方案设计

### 2.1 数据模型

```js
// 一个 session 的完整数据
{
  id: 'sess_<timestamp>_<rand>',
  title: '总结这个页面的关键观点',          // 自动生成的精简标题（首条用户消息前若干字）
  pageSnapshot: {                           // 绑定页面的快照——加载历史时无需重抓
    metadata: { title, url, description, ... },
    headings: [...],
    content: '...',
    length, truncated,
    capturedAt: 1730000000000,
  },
  history: [{ role: 'user' | 'assistant', content }, ...],
  createdAt, updatedAt,
}
```

存储位置：`chrome.storage.local`（不是 `sync`，因为 sync 单 item 8KB 上限，装不下页面正文）。

### 2.2 存储布局

```
chrome.storage.local:
  sessionIndex: [                          // 列表渲染只读这个，避免一次拉所有 body
    { id, title, pageTitle, pageUrl, createdAt, updatedAt },
    ...
  ]
  session_<id>: { ... 完整数据 ... }
  currentSessionId: 'sess_xxx'             // 侧边栏关闭重开后能恢复到上次的会话
```

### 2.3 行为变更

#### 页面绑定语义

- **删除** `chrome.tabs.onActivated` / `chrome.tabs.onUpdated` 中的自动 `fetchCurrentPage` 调用。
- 抓取页面只发生在以下三种**显式**时机：
  1. 新建 session 后用户首次需要附带页面（点 ↻ 或第一次发送时按需抓取当前 tab）
  2. 用户主动点击「↻ 重新读取」
  3. 通过载入历史 session 恢复 `pageSnapshot`（不重抓，直接用快照）
- 顶部状态条额外标识"已绑定"——切换标签后状态条不再变化，让用户清楚明白当前对话的语境是哪个页面。

#### Session 生命周期

| 时机 | 行为 |
|------|------|
| 侧边栏首次打开 | 读取 `currentSessionId`，如果存在则恢复；否则进入空白态（不自动抓页） |
| 第一次抓取页面 | 若当前 session 还没绑定，写入 `pageSnapshot`；若已绑定，弹 confirm「替换为新页面？」 |
| 用户首次发送消息 | 若 session 还没保存到 storage，生成 id + title 并落盘；之后每次 user/assistant 消息追加都增量保存 |
| 点击「➕ 新对话」 | 创建空 session（pageSnapshot 为空），等待用户抓取/对话 |
| 点击历史列表项 | 载入 `session_<id>`，渲染消息流，恢复 pageSnapshot 和 page bar |
| 点击删除 | 从 `sessionIndex` 移除并删 `session_<id>`；若删的是当前的，回退到最近的或新建空 |
| 「🗑 清空对话」原行为废弃，改为「🗑 删除当前会话」 |

#### 标题生成策略（最小可用版）

- 第一条用户消息发送时：`title = userMsg.slice(0, 24).replace(/\n/g,' ')`（截断到 24 字内）。
- 如果 session 仅有页面快照、还没用户消息：`title = '阅读: ' + pageSnapshot.metadata.title.slice(0, 20)`。
- 用户可手动重命名（双击列表项）—— 第一版可以先不做，留个 hook。
- 不引入"用 AI 生成标题"——一次额外请求成本高、引入新失败模式，价值有限。

### 2.4 UI 改动

`sidepanel.html` topbar actions 按钮组（从左到右）：

```
📋 历史    ➕ 新对话    ↻ 重读    🗑 删除    ⚙ 设置
```

**历史抽屉**（覆盖在主区上方的左滑面板，绝对定位）：

```
┌─────────────────────────┐
│ 历史会话              ✕ │
├─────────────────────────┤
│ ● 总结这个页面…          │
│   example.com · 5 分钟前│
│                          │
│ ● 提取要点…              │
│   github.com · 昨天     │
│   ...                    │
└─────────────────────────┘
```

每项：标题（一行）+ 来源页面 + 相对时间；右上角小 ✕ 删除。

### 2.5 涉及文件

| 文件 | 改动概要 |
|------|----------|
| `sidepanel.html` | 顶部按钮区新增 📋 / ➕；新增历史抽屉容器 |
| `sidepanel.css` | 抽屉样式、列表项样式、覆盖层背景 |
| `sidepanel.js` | 删除自动跟随；新增 session 模块（CRUD）；改造 `init` / `onSend` / `onClearChat` / `fetchCurrentPage` 串入 session；新增渲染历史列表与点击载入 |
| `manifest.json` | 无需变动（已有 `storage` 权限） |
| `background.js` | 无需变动 |

## 三、实施顺序

1. devlog（本文）
2. 页面绑定：先把自动跟随的两处监听删掉，验证最基本诉求满足
3. session 数据层：纯 storage 读写函数，不带 UI
4. UI 抽屉与按钮接线
5. 把 session 串入 init/send/load/delete 全链路

## 四、验证计划

- [ ] 在 A 页面对话几轮 → 切到 B → 切回 A：page bar 仍显示 A，history 仍是 A 的对话
- [ ] 关闭侧边栏再打开：恢复到上次会话
- [ ] 新建对话 → 抓页 → 发消息 → 关闭重开：能在历史列表看到，标题为首条消息前 N 字
- [ ] 点击历史列表项：消息流和 page bar 正确还原；继续追问能基于该 pageSnapshot 工作
- [ ] 删除当前会话：回退到上一条或空白状态

## 五、已知限制 / 后续可扩展

- `chrome.storage.local` 上限 ~10MB（manifest v3 默认），单页 40KB × 数百个 session 足够；超量再做修剪策略。
- 标题生成靠首条消息截断，质量一般。后续可加"用 AI 生成"按钮，按需触发。
- 暂不做导入导出 / 跨设备同步。
- 暂不做 session 内分页加载（一个 session 当前不会大到需要分页）。
