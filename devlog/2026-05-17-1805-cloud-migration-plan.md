# PageWeaver 云端化 + 账号体系 + 对话同步 完整方案

> 目标：把当前纯本地的 Chrome 扩展升级为「**本地体验不变 + 账号体系 + 云端同步 + 多端访问**」的产品形态。
> 本文档不写代码片段，只回答「要做什么、为什么这么做、有哪些坑、按什么顺序做」。

---

## 1. 现状盘点（决定改造边界）

| 维度 | 当前实现 | 问题 |
|------|---------|------|
| 形态 | Chrome 扩展（MV3），Side Panel + Service Worker | 仅 Chrome、仅单机 |
| 存储 | sessions → `chrome.storage.local`；apiKey/model → `chrome.storage.sync` | local 不跨端；sync 上限 100KB 且只能存配置 |
| 认证 | 无，扩展直接持有用户的 OpenRouter Key 在浏览器里发 API | 没有用户概念 |
| 跨端 | 仅手动 📤/📥 JSON 导出/导入 | 不实时、无冲突合并 |
| 计费 | 用户自带 Key，每人各付 OpenRouter | 商业上无法做 SaaS |
| 数据模型 | `sessionIndex[]` + 多个 `session_<id>` 对象（page snapshot + history） | 强一致的本地模型，缺乏「服务端版本号 / lastModified / softDelete」字段 |
| 调用链 | 浏览器 → OpenRouter（用户自带 Key） | Key 暴露在前端；无法服务端审计/限流 |

「云端化」的本质决策：**API 调用是否也搬到服务端？**
- 搬：可以做计费、限流、审计、运营，但你要承担 Key 与 token 成本（推荐，见 §6）。
- 不搬：仍 BYOK，云端只做对话同步与账号体系（轻量，见 §6 备选）。

下文以 **「BYOK 阶段 → 平台代付阶段」两步走** 为主线设计。

---

## 2. 总体架构（目标态）

```
┌──────────────────────────────────────────────────────────────┐
│  客户端                                                       │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐           │
│  │ Chrome 扩展 │  │ Web App     │  │ (未来) 移动 │           │
│  │ (本仓库)    │  │ Next.js     │  │ App         │           │
│  └──────┬──────┘  └──────┬──────┘  └──────┬──────┘           │
│         │                │                │                  │
│         └────────────────┼────────────────┘                  │
│              HTTPS + JWT (Access + Refresh)                  │
└────────────────────────┬─────────────────────────────────────┘
                         │
┌────────────────────────▼─────────────────────────────────────┐
│  网关层 (Cloudflare / Nginx)                                  │
│  · TLS 终结 · 限流 · WAF · 静态资源 CDN                       │
└────────────────────────┬─────────────────────────────────────┘
                         │
┌────────────────────────▼─────────────────────────────────────┐
│  API 服务 (Node.js / NestJS 或 Go)                            │
│  ┌─ Auth ────────┐ ┌─ Sessions ────┐ ┌─ Sync ─────────┐      │
│  │ /register     │ │ CRUD          │ │ /pull /push    │      │
│  │ /login        │ │ list/get/del  │ │ delta / vector │      │
│  │ /refresh      │ │ search        │ │ clock          │      │
│  │ /oauth/...    │ └───────────────┘ └────────────────┘      │
│  └───────────────┘                                            │
│  ┌─ Chat Proxy ──┐ ┌─ Billing ─────┐ ┌─ Admin ────────┐      │
│  │ SSE 流式转发  │ │ usage/quota   │ │ 用户/封禁/审计 │      │
│  │ 写用量、写历  │ │ 订阅/卡密     │ │                │      │
│  └───────────────┘ └───────────────┘ └────────────────┘      │
└──┬─────────────────┬───────────────────┬─────────────────────┘
   │                 │                   │
┌──▼─────────┐   ┌──▼──────┐        ┌──▼─────────┐
│ PostgreSQL │   │  Redis  │        │  对象存储   │
│ 用户/会话  │   │ 会话缓存│        │ 大快照/导出 │
│ 计量/账单  │   │ 限流/锁 │        │ S3 兼容     │
└────────────┘   └─────────┘        └─────────────┘
       │
┌──────▼──────────────────────────────┐
│ 外部 LLM Provider (OpenRouter 等)   │
└─────────────────────────────────────┘
```

关键原则：
1. **客户端不再持有 OpenRouter Key**（平台代付阶段）；BYOK 阶段允许「用户托管 Key 到自己的账户加密存储」。
2. **服务端是数据 source of truth**，本地是离线缓存。
3. **同步协议是显式的**，避免依赖 chrome.storage 同步的暗黑魔法。

---

## 3. 账号体系设计

### 3.1 注册 / 登录方式

| 方式 | 必要性 | 备注 |
|------|--------|------|
| 邮箱 + 密码 | ✅ 必做 | 兜底；需邮箱验证 + 密码强度 + bcrypt/argon2 |
| Magic Link (邮箱免密) | 🟡 推荐 | 适合扩展场景，没有键盘输入压力 |
| Google OAuth | ✅ 强烈推荐 | 目标用户是 Chrome 用户，转化最高 |
| GitHub OAuth | 🟡 推荐 | 开发者社区友好 |
| 微信 / 手机号 | 视市场决定 | 国内市场必备；走腾讯云短信/微信开放平台 |

### 3.2 数据表（核心字段）

```
users
  id (uuid pk)
  email (unique, citext)
  password_hash (nullable, 走 OAuth 可空)
  email_verified_at
  display_name
  avatar_url
  locale
  plan ('free' | 'pro' | 'team')
  stripe_customer_id (nullable)
  created_at / updated_at / deleted_at

oauth_identities
  id, user_id, provider ('google'|'github'|...), provider_uid, email, created_at
  unique(provider, provider_uid)

sessions_auth         (登录 session，区别于业务 session)
  id, user_id, refresh_token_hash, user_agent, ip, expires_at, revoked_at

email_verifications / password_resets
  token_hash, user_id, expires_at, used_at

api_keys_byok         (用户托管的 OpenRouter Key — 见 §6)
  user_id, provider, ciphertext, iv, last_used_at
```

### 3.3 鉴权流程

- **Access Token**：JWT，15 分钟，放内存，调 API 时 `Authorization: Bearer ...`。
- **Refresh Token**：httpOnly Cookie（Web）；扩展端因没有传统 Cookie 域可用，存 `chrome.storage.local`，仅 background.js 触及。
- **扩展端登录的两种方式**：
  1. `chrome.identity.launchWebAuthFlow` + 自家 OAuth 回调 → 拿到 token 写回 storage。
  2. 走 Web App 登录后通过 `chrome.runtime.sendMessage` / postMessage 把 token 注入扩展。
- **token 续期**：401 → 拦截 → 用 refresh 换新 access → 重试原请求（背景同步在 Service Worker 里实现）。

### 3.4 安全要点（不可省）

- 密码哈希：argon2id（memory=64MB, t=3, p=1）。
- 防撞库：登录失败计数 + 邮箱/IP 双维度滑动窗口限流（Redis）。
- 邮箱枚举：注册/登录/重置返回**统一文案**，不暴露邮箱是否存在。
- BYOK 的 Key：服务端用 KMS（AWS KMS / GCP KMS / Vault）做 envelope encryption；DB 只存密文 + IV，绝不明文，不写日志。
- JWT 密钥定期轮换；refresh token 一次性使用（rotate on use）+ 反向链检测重放。

---

## 4. 数据模型迁移：从本地到云端

### 4.1 现有结构 → 服务端结构

```
// 现在 (chrome.storage.local)
sessionIndex: [{id, title, pageTitle, pageUrl, createdAt, updatedAt}]
session_<id>: {id, title, pageSnapshot, history[], createdAt, updatedAt, persisted}

// 云端
chat_sessions
  id (uuid)
  user_id
  title
  page_url, page_title              -- 索引字段，便于搜索
  page_snapshot_ref (text|jsonb|s3) -- 大快照走对象存储 ref；小的直接 jsonb
  model, system_prompt, temperature -- 会话级覆盖配置
  created_at, updated_at
  deleted_at                        -- 软删，用于同步删除事件
  client_updated_at                 -- 客户端修改时间，CRDT 用
  version (bigint)                  -- 服务端单调递增，乐观锁
  device_id                         -- 最后写入设备

chat_messages
  id (uuid)
  session_id (fk)
  role ('system'|'user'|'assistant')
  content (text)
  reasoning (text, nullable)
  tokens_in, tokens_out, tokens_cached
  finish_reason
  model_used
  created_at
  client_created_at
  client_id (nullable)              -- 客户端生成的临时 id，用于幂等
```

要点：
- **快照分离**：page snapshot 经常上 100KB（DOM 转 Markdown），不要放在 sessions 主表里；走 jsonb 或 S3，session 表只存 ref。
- **消息独立成行**：当前实现把 history 数组整段塞一个 key，云端必须拆表，否则同步粒度太粗、单行膨胀、检索困难。
- **软删 + 时间戳**：同步系统必须能区分「未同步过」与「已删除」。

### 4.2 服务端排序与索引

- `(user_id, updated_at DESC)` —— 历史抽屉。
- `(user_id, deleted_at) WHERE deleted_at IS NULL` —— 列表查询。
- `(session_id, created_at)` —— 消息分页。
- 全文检索：PostgreSQL `tsvector` 在 title + 第一条消息上建 GIN 索引，足以撑「跨会话搜索」；规模大了再上 Meilisearch / Typesense。

---

## 5. 同步协议设计（这是最难的一块）

### 5.1 同步语义抉择

| 方案 | 优 | 劣 | 适合 |
|------|----|----|------|
| Last-Write-Wins（按 updated_at） | 简单 | 多端并发可能丢消息 | MVP 推荐 |
| 操作日志 (event sourcing) | 不丢操作，可重放 | 实现复杂、调试痛苦 | 长期重型应用 |
| CRDT (Yjs/Automerge) | 真正离线优先、自动合并 | 数据结构受限，体积膨胀 | 协同编辑类 |

**推荐 MVP 走 LWW，但消息表用 append-only 语义规避**：
- session 元数据（title / config）走 LWW。
- messages 表 append-only，只新增不修改，按 `(session_id, client_id)` 去重——多端互不冲突，且离线发送的消息回来后会被正确去重。
- 删除走软删，`deleted_at` 取较大值，永远不复活。

### 5.2 同步 API

```
POST /sync/pull
  body: { since: <server_version_or_timestamp>, device_id }
  resp: {
    sessions: [...],     // 自 since 以来变更的 session 元数据
    messages: [...],     // 自 since 以来的新增/删除消息
    tombstones: [...],   // 删除事件
    server_now: <ts>,
    next_cursor: <ts>    // 分页
  }

POST /sync/push
  body: {
    sessions_upsert: [...],
    messages_append: [...],     // 带 client_id 幂等
    sessions_delete: [...],
    device_id, base_version
  }
  resp: { applied: [...], conflicts: [...], server_version }
```

- 客户端维护 `last_sync_at` 与 `pending_ops` 队列；网络恢复后先 push 再 pull。
- 大快照异步：push 时只传 session 元数据 + snapshot hash，hash 已存在则跳过；否则单独 `POST /snapshots`（multipart）。
- 实时性：MVP 用「打开 App 拉一次 + 写操作后立即同步 + 每 60s 后台轮询」即可；后续上 SSE/WebSocket 长连接做实时下发。

### 5.3 冲突处理（最容易翻车的地方）

| 冲突 | 处理 |
|------|------|
| 两端同时改 title | LWW，按 `client_updated_at` 取大 |
| 一端删除 + 一端新增消息 | 删除生效，新增消息丢弃（或服务端反推「该 session 已被删除」让客户端撤销发送） |
| 离线发送的消息回流 | `(session_id, client_id)` 唯一索引，重复 push 静默忽略 |
| 时钟漂移 | 服务端时间为准；client_updated_at 仅作 LWW 比较时的 tiebreaker，主排序仍用 `server.updated_at` |

### 5.4 数据迁移（首次启用云端时）

老用户的 `chrome.storage.local` 历史不能扔。设计一次性迁移：
1. 登录成功后检查本地是否有 `sessionIndex`。
2. 弹窗确认「把本地 N 个会话上传到云端账户？」。
3. 走特殊的 `/sync/bootstrap` 端点，批量上传，标记本地 session 为 `cloud_id` 已绑定。
4. 上传成功后**不立刻删本地**，保留 14 天作为兜底，过期再清理。

---

## 6. LLM 调用方式：BYOK vs 平台代付

### 6.1 两阶段策略（建议）

**阶段一：BYOK（Bring Your Own Key）**
- 客户端不再硬编码 Key；用户在 Web 设置页填 OpenRouter Key，加密上传到服务端 `api_keys_byok`。
- 调用走 `POST /chat/completions`，服务端拿出 Key 转发给 OpenRouter，SSE 流式回传。
- 好处：上线快、零计费风险、零成本。
- 仍要做：限速（防 Key 滥用打爆配额）、用量记账（让用户看到自己花了多少）。

**阶段二：平台代付（SaaS 化）**
- 平台统一持有 OpenRouter / 各家 Provider 的账户。
- 用户按订阅或按 token 计费；接 Stripe（海外）/微信支付 + 支付宝（国内）。
- 必须有：配额、超额降级、月度账单、防滥用风控。

### 6.2 服务端 Chat Proxy 的实现要点

- **SSE 透传**：Node 端用 `Readable` 把 OpenRouter 的 SSE chunk 直接 pipe 给客户端，逐 chunk 解析出 token usage，落库。**不要等流结束再回**——否则首字延迟劣化。
- **可取消**：客户端断开 → 服务端 abort upstream（`AbortController`）。
- **写入时机**：assistant 消息在流结束（或客户端 abort）时一次性入库；流过程中不要每个 chunk 都写 DB。
- **缓存策略保留**：现在客户端做的 prefix 缓存、provider 路由、cache_control 标记，都要原样搬到服务端，否则成本会爆。
- **多 Provider 抽象**：现在只用 OpenRouter，但接口要预留——直连 Anthropic / 国内 DeepSeek 官方可能更便宜或更稳。

### 6.3 计费与配额

```
plans
  code ('free'|'pro'|'team')
  monthly_token_quota
  models_allowed[]
  features {}

usage_daily
  user_id, date, model, tokens_in, tokens_out, cost_cents
  pk(user_id, date, model)

subscriptions
  user_id, stripe_sub_id, plan_code, current_period_end, status

orders / invoices ...
```

风控信号：单分钟请求数、单日 token、单次请求 token、IP 多账号、新账号大额消费——任一触发 → 临时降配或人工审核。

---

## 7. 客户端改造（Chrome 扩展）

这部分是工作量最不直观的——很多原有假设要打破。

### 7.1 manifest / 权限

- 新增 `host_permissions`：`https://api.pageweaver.app/*`、`https://pageweaver.app/*`。
- 新增 `identity` 权限（OAuth 流程）。
- 已有 `<all_urls>` 不能去（要继续抓页面）。
- CSP：默认 MV3 CSP 已禁 inline；如新增 Web 组件嵌入，注意 `connect-src` 白名单。

### 7.2 代码结构调整

```
src/
  api/              -- 服务端 SDK（auth/sessions/messages/sync/chat）
  auth/             -- 登录态、token 刷新、OAuth flow
  sync/             -- pull/push、pending 队列、冲突合并
  storage/
    local.ts        -- 现在 chrome.storage.local 的封装（保留，作为缓存层）
    repo.ts         -- 上层仓库：先读本地，后台同步，写入双写
  ui/sidepanel/...
  background/
    sync-loop.ts    -- 周期性同步、网络变化触发
    token-refresh.ts
```

关键模式：**Repository 双写**——UI 永远先读本地、立即响应；写操作先落本地 + 入 pending 队列，再异步 push 服务端。失败留在队列里，下次重试。

### 7.3 流式回包改造

现在 `sidepanel.js` 直接 `fetch(OPENROUTER_URL, ...)` 拿 SSE。改造后：
- URL 改为 `https://api.pageweaver.app/v1/chat/completions`；header 改为 `Authorization: Bearer <access_token>`。
- 响应仍是 SSE，结构尽量与 OpenRouter 兼容（推荐：服务端用同一 schema 透传 + 多加一个 `event: usage` 收尾事件，把准确的 token 数和已落库的 message_id 推回来，让客户端绑定本地消息和云端消息）。
- token 401 → background 静默 refresh → 重试。

### 7.4 离线体验

扩展的独特价值是「打开就用」，**不能因为登录态过期 / 网络挂了就罢工**：
- 未登录：仍允许本地新建 session、抓页面，但发消息提示「请登录后可使用云端模型」。
- 已登录但离线：sessions 仍可读写本地，发消息排队；恢复网络后弹「N 条消息待发送」。
- 登出：保留本地数据快照（标记 `owner=local`），不强删，等下次登录合并。

### 7.5 设置页变化

- 移除「填 OpenRouter Key」字段（阶段二）/ 改为可选高级项（BYOK 阶段）。
- 新增账户区：登录状态、用量、订阅、退出、删除账户（GDPR）。
- 模型选择：从云端拉「该用户当前 plan 可用模型列表」，不再硬编码。

---

## 8. Web 端（新增）

如果只有扩展，"云端"价值打折——加一个轻量 Web 端能解锁手机查看、跨浏览器使用。

- 框架：Next.js (App Router) + Tailwind。
- 复用：Markdown 渲染 (marked + DOMPurify)、session 列表 UI、消息气泡——可以从扩展抽出共享 package。
- 差异：Web 端没有「抓当前网页」能力，但可以：
  - 粘贴 URL → 后端抓页面（headless Chromium / Playwright 服务）。
  - 上传文件（PDF/MD/TXT）作为上下文。
- SEO / 营销页 / 文档站同源，转化路径短。

后续可加 PWA 离线缓存，逐步逼近原生体验。

---

## 9. 后端技术栈选择

| 维度 | 推荐 | 备选 | 决策依据 |
|------|------|------|---------|
| 语言/框架 | Node.js + NestJS（或 Fastify） | Go + Echo / Python + FastAPI | 与前端共享 TypeScript 类型；SSE 生态成熟 |
| 数据库 | PostgreSQL 16 | MySQL 8 | jsonb、tsvector、citext 都用得上 |
| 缓存/限流 | Redis 7 | Memcached | 限流脚本（lua）、订阅发布、临时锁 |
| 对象存储 | S3 / R2 / OSS | 本机磁盘（开发） | 大快照、用户导出包 |
| 队列 | BullMQ (基于 Redis) | RabbitMQ / SQS | 异步邮件、用量聚合、订阅清算 |
| 邮件 | Resend / SES | Mailgun | 验证邮件、密码重置、账单 |
| 鉴权库 | 自写 + jose | Lucia / NextAuth | 跨端（扩展 + Web）要可控 |
| 日志 | pino + Loki/Grafana | OpenTelemetry + Datadog | LLM 请求追踪很重要 |
| 错误 | Sentry | Bugsnag | 前端 + 后端双端接入 |
| 部署 | Docker + Fly.io / Railway → 后期 K8s | Vercel（仅前端）+ 独立 API | 起步要快，能横扩 |

**单一区域起步**（如新加坡或法兰克福），目标用户在国内则另外考虑：
- 备案 / ICP（国内域名）；
- 数据合规（个人信息保护法、出境评估）；
- 可能需要分区部署（海外一套、国内一套）。

---

## 10. 隐私、合规与法律

| 项 | 必须做 |
|----|--------|
| 隐私政策 | 明确：抓取的网页正文会发给哪些 LLM provider、保留多久、是否用于训练 |
| 服务条款 | 用户行为限制、计费规则、终止条款 |
| 数据删除 | 「删除账户」按钮要真删（含 S3、日志中的 PII）；提供导出（GDPR 数据可携权） |
| Cookie | Web 端 Cookie banner（如面向欧盟） |
| LLM 选型 | OpenRouter 各 provider 的数据政策不同——付费版多承诺不留存/不训练，要在隐私页讲清 |
| 网页抓取 | 不上传到平台不存储（除非用户主动保存到 session）；明确告知扩展能看到登录态内容 |
| Chrome Web Store | 提交审核要写明远程代码不再加载、host_permissions 用途、隐私政策链接 |
| 未成年人 | 注册年龄门槛（13/16，依地区） |

---

## 11. 可观测性 & 运维

- **请求级追踪**：每个 chat 请求一个 trace_id，串起 客户端 → 网关 → API → upstream LLM 的耗时和 token；用户报错时凭 trace_id 一键查到链路。
- **关键 SLI**：登录成功率、同步成功率、SSE 首 token 延迟 (TTFT)、流断开率、消息落库失败率。
- **告警**：upstream 5xx 比例、token 异常增长（被刷）、refresh token 失败激增（密钥泄露征兆）。
- **运营后台**：用户搜索、用量曲线、人工封禁、退款、模型成本面板（按 plan / 按 provider）。
- **备份**：PostgreSQL 每日全量 + 实时 WAL 推 S3；对象存储跨区复制。**演练恢复**，没演练过的备份等于没备份。

---

## 12. 实施路线图（按 milestone）

> 时间是个粗略估算，假设 1 名后端 + 1 名前端 + 兼职设计的小团队。

**M0（1 周）：技术决策与脚手架**
- 域名、邮件域、Stripe/支付宝沙箱、Sentry、Cloudflare 申请到位。
- 选定后端框架，搭建 monorepo（pnpm workspaces）：`apps/api`、`apps/web`、`apps/extension`、`packages/shared`。
- 数据库 schema v0、迁移工具（Prisma 或 Drizzle）。

**M1（2–3 周）：账号体系 MVP**
- 邮箱注册/登录、Magic Link、Google OAuth。
- access/refresh token、邮箱验证、密码重置。
- Web 端登录页、账户页（最简）。

**M2（3–4 周）：同步协议 + 服务端数据层**
- sessions/messages CRUD、`/sync/pull` `/sync/push`、device_id、软删、幂等。
- 大 snapshot 走对象存储。
- 数据迁移端点（接收老版本扩展的 `sessionIndex` 一次性上传）。

**M3（2–3 周）：扩展接入云端（BYOK 模式）**
- 扩展接入登录、token 刷新。
- Repository 双写 + 同步循环 + 离线队列。
- BYOK：把用户 Key 加密上传，chat 调用走平台 proxy。
- 一次性「上传本地历史到云」迁移弹窗。

**M4（2 周）：Web 端 MVP**
- 历史列表 / 阅读 / 新建对话（URL 粘贴模式）。
- 与扩展共享 UI 组件。
- 同步实时性（SSE 通知 or 60s 轮询）。

**M5（2–3 周）：计费与 SaaS 化**
- 接 Stripe 订阅、配额表、用量记账。
- 平台代付模式开关；free plan 可灰度推。
- 用户后台显示用量、账单、订阅管理。

**M6（持续）：体验与增长**
- 实时同步（WebSocket）、跨会话全文搜索、分享会话（公开链接，只读）、团队空间、移动 PWA、Edge/Firefox 扩展、提示词市场……

---

## 13. 风险与未决问题

| 风险 | 缓解 |
|------|------|
| 网页正文体积大，长期积累把 DB 撑爆 | 阈值以上走对象存储；定期清理 N 天未访问会话的 snapshot（保留消息） |
| OpenRouter 限流或封号 | 多 provider 直连兜底；单账号配额监控 |
| 扩展端登录 OAuth 体验差 | 用 `chrome.identity` + 自家回调；提前做可用性测试 |
| 同步 bug 导致丢消息 | append-only 消息表 + client_id 幂等 + 全量「客户端日志可导出」按钮便于排查 |
| 国内访问延迟与合规 | 视用户分布决定是否单独部一套国内实例 |
| 成本失控（平台代付） | 默认低额度 + 模型白名单 + 单请求 token 上限 + 实时成本告警 |

---

## 14. TL;DR 给决策者

要从「单机扩展」走到「云端 SaaS」，无法增量小修，至少要：

1. **后端从零搭一套**：账号体系 + sessions/messages API + 同步协议 + chat proxy + 计费。
2. **数据模型从「整 session 一行 JSON」拆成「session + message + snapshot」三表**，并加版本号/软删/幂等字段。
3. **扩展端引入登录态与同步层**，UI 仍优先读本地，写操作走双写。
4. **建议两阶段上线**：先 BYOK 把同步跑通、用户低门槛迁过来；再开平台代付与订阅。
5. **配套 Web 端**才能让"云端"价值落地（手机/跨浏览器）。
6. **隐私、合规、可观测性、计费风控**不是后置项，跟功能并行做，否则上线第一周就被刷爆或被投诉。

整体工期：**3 名工程师全力做，约 4–5 个月到 MVP 上线（含订阅）**；BYOK 同步只跑通约 2 个月。
