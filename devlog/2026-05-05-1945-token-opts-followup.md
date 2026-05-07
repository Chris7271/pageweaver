# Token 优化补丁与结构化输入

承接 `2026-05-05-1906-token-cost-optimization.md` 的"已知漏洞"部分。

## 一、Provider 路由固定（Patch A）

**问题**：OpenRouter 默认按动态路由分发请求，第一次发到 DeepSeek 官方、第二次可能发到 Fireworks——两个 host 的 prefix cache 互不可见，缓存失效。

**修复**：`reqBody.provider = { sort: 'price' }`。固定按"价格优先"排序，等价于把同模型请求**钉到同一上游 host**，让 cache 命中变得稳定（顺带也是最便宜的）。

## 二、Anthropic 单轮亏损保护（Patch B）—— **撤回**

原本计划：仅当 `history.length >= 1` 时才发 `cache_control`，避免单轮请求多付 1.25x。

重算后撤回。设单次 prefix 成本 = 1：

| N | 无缓存 | 始终开 | 条件式（仅 N≥2 开） |
|---|--------|--------|--------------------|
| 1 | 1.0 | 1.25 | 1.0 |
| 2 | 2.0 | 1.35 | 2.25 |
| 3 | 3.0 | 1.45 | 2.35 |
| 5 | 5.0 | 1.65 | 2.55 |

条件式仅在 N=1 节省 0.25，但 N≥2 时**比始终开多花 0.9**。本工具是多轮场景为主，始终开更划算。

## 三、`max_tokens`：2048 → 4096 + 截断检测

**问题**：2048 上限对长摘要、长翻译可能不够；用户也无从感知输出被截断。

**修复**：
- 上限提至 4096（`max_tokens` 是上限不是目标，模型只输出实际需要的 token，不会因此多花钱）。
- 流结束时若 `finish_reason === 'length'`，在气泡下方挂一行黄色告警：「⚠ 输出达到 max_tokens 上限被截断，可继续追问"接着写"让模型续写」。

## 四、结构化输入：DOM → Markdown（重要）

**问题**：原 `extractPageContent` 用 `mainEl.innerText`，把页面所有结构都拍平成纯文本：
- 标题、段落混在一起，模型得猜哪是 heading
- 列表项变成换行文本
- 代码块、表格的格式完全丢失
- 链接的 URL 全部丢失

**收益分析**：纯文本 vs Markdown 的 token 数大致**相当**（甚至略多 1-3%），但**信息密度天差地别**：模型不再需要花 attention 去推断结构。对于"这页有几个章节"、"列出表格里所有商品"、"提取所有链接" 这类问题，质量和准确率提升显著。

**实现**：在 `background.js` 的 `extractPageContent` 内嵌一个 `domToMarkdown(root)` 子函数（约 130 行），按 DOM 子树递归输出 Markdown：

| 元素 | 输出 |
|------|------|
| `h1`-`h6` | `#`-`######` |
| `p` | 段落（前后空行） |
| `ul/ol/li` | `- ` / `1. ` 含层级缩进 |
| `pre/code` | ` ``` ` 围栏 + language 自动识别（`class="language-xxx"`） |
| 行内 `code` | `` ` `` |
| `strong/b` `em/i` `del/s` | `**` `*` `~~` |
| `blockquote` | `>` 前缀 |
| `a[href]` | `[text](href)`，跳过 `#` 锚点和 `javascript:` |
| `img[alt]` | `![alt]`（**不带 src**，省 token，模型也看不见图片） |
| `table` | 标准 Markdown 表格 |

不引入 turndown / Readability 等依赖（避免扩展 +120KB）；自写实现覆盖了 95% 常见页面元素。复杂页面如果 Markdown 转换为空（< 80 字符）会回退到原 innerText，保底不挂。

**system prompt 同步更新**：明确告诉模型"`# 页面正文` 段落里的 `##` 是原页面的二级标题"，这样模型回答"列出文章的章节结构"时可以直接基于 `##` 来回答，不再需要从全文里推断。

## 五、变更文件

- `sidepanel.js`：`provider.sort`、`max_tokens=4096`、`finish_reason` 检测、`appendWarningRow`、system prompt 文案
- `sidepanel.css`：`.warn-row` 黄色告警样式
- `background.js`：`extractPageContent` 重写 —— 内嵌 `domToMarkdown`
- `options.js`：DEFAULT_PROMPT 同步说明 Markdown 输入格式

## 六、验证清单

- [ ] 在 GitHub README、Wikipedia、技术博客这类结构丰富的页面抓取后，气泡中显示的「已读取页面」字数是否合理；问"列出本页的所有章节"，模型能否直接给出层级清单（应该可以，因为 `#` 已直接标在内容里）
- [ ] 抓含表格的页面（如对比表），问"按表格内容回答..."，模型应能正确读出列
- [ ] 输出超过 4096 token 时，警告条出现
- [ ] 同会话第 2 次发送，usage 行 `cached_tokens` > 0
