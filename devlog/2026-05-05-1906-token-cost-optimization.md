# Token 成本优化

## 一、问题

每次向 OpenRouter 发请求，都会把：
- system prompt（~700 字符）
- 页面正文（最多 40K 字符）
- 完整历史对话

全量发回去。一次 5 轮的对话，等于把页面正文重发 5 次，token 浪费严重。

## 二、各 provider 的缓存机制

| Provider | 缓存方式 | 命中价格 | 是否需显式标记 |
|----------|----------|----------|----------------|
| **DeepSeek** | 自动 prefix cache | ~10% 输入价 | ❌ 不需要，按 prefix 自动命中 |
| **OpenAI**（GPT-4o+） | 自动 prefix cache（>1024 tokens 才生效） | ~50% 输入价 | ❌ 自动 |
| **Anthropic** | ephemeral cache | 读 10%、写 125% | ✅ 必须 `cache_control: {type:'ephemeral'}` |
| **Google Gemini** | implicit cache（>2048 tokens） | 25% 输入价 | ❌ 自动 |

共同要求：**前缀稳定**。只要 `system + page + history[..n]` 的前缀字节完全一致，下一次请求就能命中。

## 三、本项目的优化策略

### 1. 维持前缀稳定（覆盖所有自动缓存的 provider）
- 每次构造 messages 时**严格相同的顺序**：`system prompt → page block → history → 当前 user`
- 页面正文取自 `session.pageSnapshot`（一次抓取后冻结），保证 page block 文本一致。
- 系统提示词来自 `cfg.systemPrompt`，会话中不变。

### 2. Anthropic 显式标记
检测 `model` 以 `anthropic/` 开头时，把 page block 改用 content blocks 形式并附 `cache_control`：

```js
{
  role: 'system',
  content: [
    { type: 'text', text: pageBlock, cache_control: { type: 'ephemeral' } }
  ]
}
```

注意：第一次写入会有 1.25x 写入费，后续读取 0.1x，**至少 2 次复用**才回本。对侧边栏多轮对话场景这是稳赚的。

### 3. 历史窗口
对话长了之后，最早的几轮对实际问题已经无关，但每次都重发会持续吃 token。

策略：保留最近 **12 条消息（约 6 轮）**，多余的丢弃。
- 系统提示和页面快照不动 → 缓存仍能命中
- 旧轮次脱落 → 单次 request 体积减小
- 分母小了，cache miss 时的代价也小

### 4. 页面正文压缩
DOM 提取得到的纯文本里有大量冗余空白：

- 末尾空格 → 删
- 连续 3+ 空行 → 压成 2 行
- 行内连续 2+ 空格 → 压成 1 个

实测可省 5-12% 的字符（依网站而异）。压缩在抓取后入 `pageSnapshot` 之前做一次即可。

### 5. `usage.include` 透明化
OpenRouter 支持在请求里加 `usage: { include: true }`，流式响应最后一帧会带：

```json
{ "usage": {
    "prompt_tokens": 1234,
    "completion_tokens": 567,
    "prompt_tokens_details": { "cached_tokens": 1100 }
}}
```

在每条 AI 回复底下展示一行小字：
> `📊 输入 1234 (缓存 1100) · 输出 567`

让用户**看得见**缓存命中率，方便他验证优化效果。

### 6. `max_tokens` 兜底
默认 `max_tokens: 2048`，避免模型偶尔失控写小作文导致单次飙费。

### 7. 不再每次重发页面（的反思）
现在的逻辑是「`includePageEl.checked && session.pageSnapshot` 就发」——意味着每轮都重发。

考虑过的替代方案：「只在第一次发，之后省略」——**否决**。原因：
- 自动 prefix cache 已经把这部分的成本压到 10%~50%
- 一旦省略，模型在多轮里就丢了页面上下文，可能开始幻觉
- 缓存命中时，发不发其实差别只在 cache read 价格，这点钱省下来不值

所以决策：**继续每次都发，但靠 cache 把成本压下去**。

## 四、涉及文件

| 文件 | 改动 |
|------|------|
| `sidepanel.js` | 重写 `buildMessagesForAPI` 加 cache_control 与历史窗口；`fetchCurrentPage` 抓取后压缩正文；`streamChat` 加 `usage.include` 与 `max_tokens`，捕获 usage 并返回；`onSend` 渲染 usage 行 |
| `sidepanel.css` | usage 行小字样式 |

不改：HTML / options（用户可见的设置项不变；优化全在底层）。

## 五、验证

- [ ] 第一次发送：usage 行显示无缓存命中（`cached_tokens` ≈ 0）
- [ ] 第二次同会话发送：缓存命中显著（cached ≥ 系统提示+页面 token 数）
- [ ] 切换不同 provider（DeepSeek / Anthropic / OpenAI），都能看到 usage
- [ ] 对话超过 12 条后，request 体积不再无限增长（看 prompt_tokens 趋于稳定）
- [ ] Anthropic 模型第一轮 prompt_tokens_details 含 cache_creation；第二轮含 cache_read
