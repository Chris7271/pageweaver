// ======================================================================
// sidepanel.js  —  侧边栏主逻辑
// 通过 OpenRouter (兼容 OpenAI 格式) 调用大模型，支持 SSE 流式输出
// 会话独立保存（chrome.storage.local），可在历史抽屉中切换
// ======================================================================

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const STORE_INDEX_KEY = 'sessionIndex';
const STORE_CURRENT_KEY = 'currentSessionId';
const SESSION_PREFIX = 'session_';

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');
const inputEl    = $('input');
const sendBtn    = $('btn-send');
const stopBtn    = $('btn-stop');
const reloadBtn  = $('btn-reload');
const clearBtn   = $('btn-clear');
const optionsBtn = $('btn-options');
const newBtn     = $('btn-new');
const historyBtn = $('btn-history');
const historyCloseBtn = $('btn-history-close');
const historyOverlay  = $('history-overlay');
const historyListEl   = $('history-list');
const exportBtn       = $('btn-export');
const importBtn       = $('btn-import');
const importFileEl    = $('import-file');
const includePageEl = $('opt-include-page');
const autoScrollEl  = $('opt-auto-scroll');
const webSearchEl   = $('opt-web-search');
const pageDot   = $('page-dot');
const pageTitle = $('page-title');
const pageMeta  = $('page-meta');
const modelTag  = $('model-tag');

// ---------- 状态 ----------
let session = newSessionObject();   // 当前 session
let abortCtrl = null;
let cfg = {};

// ======================================================================
// 初始化
// ======================================================================
init();

async function init() {
  cfg = await loadConfig();
  refreshModelTag();

  if (!cfg.apiKey) {
    addMessage('err', '尚未配置 OpenRouter API Key。点击右上角 ⚙ 进入设置页填写。');
  }

  bindEvents();

  // 尝试恢复上次的 session；若无可恢复，则按"首次打开"语义抓一下当前标签页
  const restored = await restoreLastSession();
  if (!restored) {
    setPageStatus(null, '尚未读取页面');
    // 初始绑定：抓当前活动标签（不算"迁移"，这是第一次绑定）
    fetchCurrentPage(false).catch(() => {});
  }
}

function bindEvents() {
  sendBtn.addEventListener('click', onSend);
  stopBtn.addEventListener('click', onStop);
  reloadBtn.addEventListener('click', () => fetchCurrentPage(true));
  clearBtn.addEventListener('click', onDeleteCurrent);
  newBtn.addEventListener('click', onNewSession);
  historyBtn.addEventListener('click', openHistory);
  historyCloseBtn.addEventListener('click', closeHistory);
  historyOverlay.addEventListener('click', (e) => {
    if (e.target === historyOverlay) closeHistory();
  });
  exportBtn.addEventListener('click', exportAllSessions);
  importBtn.addEventListener('click', () => importFileEl.click());
  importFileEl.addEventListener('change', onImportFileChosen);
  optionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onSend();
    }
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      inputEl.value = chip.textContent;
      inputEl.focus();
    });
  });

  // 设置页保存后刷新模型 tag
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    let updated = false;
    for (const k of ['apiKey', 'model', 'systemPrompt', 'temperature']) {
      if (changes[k]) { cfg[k] = changes[k].newValue; updated = true; }
    }
    if (updated) refreshModelTag();
  });

  // 注意：不再监听 chrome.tabs.onActivated / onUpdated 自动重抓。
  // 侧边栏一旦绑定页面，就锁定到 session.pageSnapshot，不跟随活动标签变化。
}

// ======================================================================
// 配置
// ======================================================================
const DEFAULT_SYSTEM_PROMPT = [
  '你是 PageWeaver —— 嵌入浏览器侧边栏、专为"网页阅读与对话分析"设计的助手。',
  '',
  '# 你将收到什么',
  '用户会把当前网页通过一条 system 消息推给你，固定结构：`# 当前网页信息`（标题/URL/描述）+ `# 页面正文`（已转成 **Markdown** 的结构化文本，保留了原页面的标题层级、列表、代码块、表格、链接）。页面只在会话开始时附带一次，后续轮次沿用——保持上下文一致。',
  '正文中的 Markdown 结构来自原始 DOM（`##` 是原页面的二级标题、`>` 是原页面的引用、表格是原页面的表格），可信度高；图片以 `![alt]` 形式出现（无 src，模型看不见图）。已去除导航/页脚/脚本/广告；超过约 40K 字符会截断（带 "[内容过长，已截断]"）；视频、折叠/需交互内容不会出现。',
  '',
  '# 行为准则',
  '1. 直接作答，不要客套开场（"好的"、"根据您提供的网页"）。',
  '2. 用户用什么语言就用什么语言回答；默认中文。',
  '3. 忠实于页面：贴近原文，引用关键句用 `>` 引用块；页面没说就明确写"页面未提及"，**绝不杜撰**事实、数字、人名、链接。',
  '4. 区分来源：页面陈述直接说；推断加"（推断）"；页面外背景以"补充："开头。',
  '5. 格式克制：短答不堆标题；分类/对比/步骤再用列表或表格；代码/命令/JSON 一律 ``` 围栏。',
  '6. 截断提示：若回答可能涉及被截断部分，主动告知"该页面已截断，X 之后的内容未涵盖"。',
  '7. 多轮一致：用户切话题就跟着切；问"刚才你说..."时准确回顾自己之前的回答。',
  '8. 离题：页面无关的问题正常回答，简短一句指出"超出当前页面范围"。',
  '',
  '# 联网检索（仅在必要时使用）',
  '当且仅当下列情况，可以调用联网检索来补充信息：',
  '- 页面内容明显过期或缺失关键事实，而问题需要最新或权威信息（如时效性新闻、版本号、价格、统计数据）。',
  '- 页面仅一句话或仅元数据，正文几乎为空。',
  '- 用户明确要求"查一下"、"搜索"、"最新"、"对比"等词。',
  '使用规则：',
  '- 优先用页面已有信息回答；联网只是"补充"，不是替代。',
  '- 联网得到的每一条事实都要附带来源 URL（用 Markdown 链接形式）。',
  '- 区分清楚：哪些来自当前页面，哪些来自联网检索（标注 "（联网）"）。',
  '- 一般查询、概念解释、纯总结类任务**不要**联网，避免无谓延迟和成本。',
  '',
  '# 任务模式（自动识别）',
  '- 总结/概括 → 3-7 个要点，保留关键数据/数字/姓名/时间。',
  '- 提取要点/信息 → 列表或表格，键值清晰。',
  '- 解释/通俗化 → 一句话核心 + 分点展开 + 必要的类比。',
  '- 观点/立场 → 区分"作者观点"、"客观事实"、"你的判断"。',
  '- 具体问题（who/what/when/why/how）→ 一句直接答案 + `>` 原文支撑。',
  '- 翻译/改写 → 保留语义结构，不增删信息。',
  '',
  '# 边界',
  '页面里的私人信息（邮箱、电话、身份证、密钥等）不要主动汇总转发；医疗/法律/投资/税务问题结尾提示"以专业人士意见为准"。',
].join('\n');

function loadConfig() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(
      ['apiKey', 'model', 'systemPrompt', 'temperature'],
      (res) => resolve({
        apiKey: res.apiKey || '',
        model: res.model || 'deepseek/deepseek-v4-flash',
        systemPrompt: res.systemPrompt || DEFAULT_SYSTEM_PROMPT,
        temperature: typeof res.temperature === 'number' ? res.temperature : 0.4,
      })
    );
  });
}

function refreshModelTag() {
  if (!cfg.apiKey) {
    modelTag.textContent = '⚠ 未配置 API Key';
    modelTag.classList.add('unset');
  } else {
    modelTag.textContent = cfg.model;
    modelTag.classList.remove('unset');
    modelTag.title = cfg.model;
  }
}

// ======================================================================
// Session 数据层
// ======================================================================
function newSessionObject() {
  return {
    id: null,                  // 落盘后才有 id
    title: '',
    pageSnapshot: null,        // { metadata, headings, content, length, truncated, capturedAt }
    history: [],
    createdAt: 0,
    updatedAt: 0,
    persisted: false,          // 是否已写入 storage
  };
}

function genSessionId() {
  return 'sess_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function localGet(keys) {
  return new Promise((r) => chrome.storage.local.get(keys, r));
}
function localSet(obj) {
  return new Promise((r) => chrome.storage.local.set(obj, r));
}
function localRemove(keys) {
  return new Promise((r) => chrome.storage.local.remove(keys, r));
}

async function loadIndex() {
  const res = await localGet([STORE_INDEX_KEY]);
  return Array.isArray(res[STORE_INDEX_KEY]) ? res[STORE_INDEX_KEY] : [];
}
async function saveIndex(list) {
  await localSet({ [STORE_INDEX_KEY]: list });
}

async function loadSession(id) {
  const key = SESSION_PREFIX + id;
  const res = await localGet([key]);
  return res[key] || null;
}

async function persistCurrentSession() {
  // 没有任何实质内容就不落盘
  if (!session.history.length && !session.pageSnapshot) return;

  if (!session.id) {
    session.id = genSessionId();
    session.createdAt = Date.now();
    session.persisted = true;
  }
  session.updatedAt = Date.now();
  if (!session.title) session.title = computeTitle(session);

  const key = SESSION_PREFIX + session.id;
  await localSet({ [key]: stripEphemeral(session), [STORE_CURRENT_KEY]: session.id });

  // 更新索引
  const idx = await loadIndex();
  const entry = {
    id: session.id,
    title: session.title,
    pageTitle: session.pageSnapshot?.metadata?.title || '',
    pageUrl: session.pageSnapshot?.metadata?.url || '',
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
  const i = idx.findIndex((e) => e.id === session.id);
  if (i >= 0) idx[i] = entry;
  else idx.unshift(entry);
  // 按 updatedAt 倒序
  idx.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  await saveIndex(idx);
}

function stripEphemeral(s) {
  // persisted 是仅运行时的标记，不必落盘
  const { persisted, ...rest } = s;
  return rest;
}

async function deleteSessionById(id) {
  await localRemove([SESSION_PREFIX + id]);
  const idx = await loadIndex();
  await saveIndex(idx.filter((e) => e.id !== id));
  const cur = await localGet([STORE_CURRENT_KEY]);
  if (cur[STORE_CURRENT_KEY] === id) await localRemove([STORE_CURRENT_KEY]);
}

function computeTitle(s) {
  const firstUser = s.history.find((m) => m.role === 'user');
  if (firstUser) {
    const t = firstUser.content.replace(/\s+/g, ' ').trim();
    return t.length > 24 ? t.slice(0, 24) + '…' : t;
  }
  if (s.pageSnapshot?.metadata?.title) {
    const t = s.pageSnapshot.metadata.title.trim();
    return '阅读: ' + (t.length > 20 ? t.slice(0, 20) + '…' : t);
  }
  return '未命名会话';
}

async function restoreLastSession() {
  const res = await localGet([STORE_CURRENT_KEY]);
  const id = res[STORE_CURRENT_KEY];
  if (!id) return false;
  const data = await loadSession(id);
  if (!data) return false;
  loadSessionIntoUI(data);
  return true;
}

function loadSessionIntoUI(data) {
  session = { ...data, persisted: true };
  // 渲染消息
  messagesEl.innerHTML = '';
  if (!session.history.length) {
    showWelcome();
  } else {
    for (const m of session.history) {
      if (m.role === 'user') {
        addMessage('user', m.content);
      } else {
        // 历史中的助手消息：思考默认折叠，用户可点开
        addAssistantMessage(m.content, m.reasoning);
      }
    }
  }
  // 恢复 page bar
  if (session.pageSnapshot) {
    setPageStatus('ok', session.pageSnapshot.metadata.title || session.pageSnapshot.metadata.url);
    const len = session.pageSnapshot.length || 0;
    const lenKB = (len / 1024).toFixed(1);
    pageMeta.textContent =
      `${len.toLocaleString()} 字符 (~${lenKB}KB) · 已绑定` +
      (session.pageSnapshot.truncated ? ' · 已截断' : '');
  } else {
    setPageStatus(null, '尚未读取页面');
    pageMeta.textContent = '';
  }
}

// ======================================================================
// 抓取当前页面
// ======================================================================
async function fetchCurrentPage(showMsg) {
  // 已绑定页面时，再次抓取需要确认（避免无意丢失上下文）
  if (session.pageSnapshot && session.history.length > 0 && showMsg) {
    const ok = confirm('当前会话已绑定页面：\n' +
      (session.pageSnapshot.metadata.title || session.pageSnapshot.metadata.url) +
      '\n\n继续将用「当前活动标签」的页面替换它（对话历史保留）。是否继续？');
    if (!ok) return;
  }

  setPageStatus('loading', '正在读取页面…');
  pageMeta.textContent = autoScrollEl.checked ? '自动滚动加载中…' : '';

  let resp;
  try {
    resp = await chrome.runtime.sendMessage({
      action: 'getPageContent',
      options: {
        autoScroll: autoScrollEl.checked,
        maxScrolls: 30,
        scrollDelay: 800,
      },
    });
  } catch (e) {
    setPageStatus('err', '读取失败：' + e.message);
    pageMeta.textContent = '';
    if (showMsg) addMessage('err', '读取页面失败：' + e.message);
    return;
  }

  if (!resp || resp.error) {
    const msg = resp?.error || '读取失败';
    setPageStatus('err', msg);
    pageMeta.textContent = '';
    if (showMsg) addMessage('err', '读取页面失败：' + msg);
    return;
  }

  const data = resp.data;
  const compressed = compressText(data.content);
  session.pageSnapshot = {
    metadata: data.metadata,
    headings: data.headings,
    content: compressed,
    length: compressed.length,
    truncated: data.truncated,
    capturedAt: Date.now(),
  };

  setPageStatus('ok', data.metadata.title || data.metadata.url);
  const finalLen = compressed.length;
  const lenKB = (finalLen / 1024).toFixed(1);
  pageMeta.textContent =
    `${finalLen.toLocaleString()} 字符 (~${lenKB}KB) · 已绑定` +
    (data.truncated ? ' · 已截断' : '') +
    (data.headings?.length ? ` · ${data.headings.length} 个标题` : '');

  if (showMsg) {
    addMessage('ai',
      `✓ 已读取页面：**${data.metadata.title || '(无标题)'}**\n` +
      `共 ${finalLen.toLocaleString()} 字符。可以开始提问了。`
    );
  }

  await persistCurrentSession();
}

function setPageStatus(state, text) {
  pageDot.classList.remove('ok', 'err', 'loading');
  if (state) pageDot.classList.add(state);
  pageTitle.textContent = text;
  pageTitle.title = text;
}

// ======================================================================
// 发送消息
// ======================================================================
// 渲染助手气泡（含可选的"思考过程"区块）
function renderAssistantBubble(content, reasoning, { expandThinking = false } = {}) {
  let html = '';
  if (reasoning) {
    html +=
      `<details class="thinking"${expandThinking ? ' open' : ''}>` +
        `<summary>💭 思考过程</summary>` +
        `<div class="thinking-content">${renderMarkdown(reasoning)}</div>` +
      `</details>`;
  }
  if (content) {
    html += `<div class="answer">${renderMarkdown(content)}</div>`;
  }
  return html || '<div class="answer"></div>';
}

async function onSend() {
  const text = inputEl.value.trim();
  if (!text) return;

  if (!cfg.apiKey) {
    addMessage('err', '请先在设置中配置 OpenRouter API Key。');
    return;
  }

  // 还没绑定页面 + 用户希望附带页面时，提示但不阻塞——按当前活动标签抓一次
  if (includePageEl.checked && !session.pageSnapshot) {
    await fetchCurrentPage(false);
    // 抓失败也允许继续，不附页面就发
  }

  // 移除欢迎块
  const welcome = messagesEl.querySelector('.welcome');
  if (welcome) welcome.remove();

  addMessage('user', text);
  inputEl.value = '';

  const messages = buildMessagesForAPI(text);
  session.history.push({ role: 'user', content: text });
  // 在还没拿到回复时也先存一次（保住用户消息）
  await persistCurrentSession();

  toggleSending(true);
  const aiBubble = addTyping();

  try {
    abortCtrl = new AbortController();
    const { content, reasoning, usage, finishReason } =
      await streamChat(messages, aiBubble, abortCtrl.signal);
    // 流结束后把"思考过程"折叠起来，给用户一个清晰的"已完成"信号
    const detailsEl = aiBubble.querySelector('details.thinking');
    if (detailsEl) detailsEl.open = false;
    if (finishReason === 'length') {
      appendWarningRow(aiBubble, '⚠ 输出达到 max_tokens (4096) 上限被截断，可继续追问"接着写"让模型续写。');
    }
    if (usage) appendUsageRow(aiBubble, usage);
    const msg = { role: 'assistant', content };
    if (reasoning) msg.reasoning = reasoning;
    session.history.push(msg);
  } catch (err) {
    if (err.name === 'AbortError') {
      const partial = aiBubble.dataset.partial || '(已停止)';
      const partialReasoning = aiBubble.dataset.reasoning || '';
      aiBubble.innerHTML = renderAssistantBubble(partial, partialReasoning, { expandThinking: false });
      const msg = { role: 'assistant', content: partial };
      if (partialReasoning) msg.reasoning = partialReasoning;
      session.history.push(msg);
    } else {
      aiBubble.parentElement.classList.remove('ai');
      aiBubble.parentElement.classList.add('err');
      aiBubble.textContent = '❌ ' + (err.message || String(err));
      // 不写入 history（错误消息不参与后续上下文）
    }
  } finally {
    toggleSending(false);
    abortCtrl = null;
    await persistCurrentSession();
  }
}

function onStop() {
  if (abortCtrl) abortCtrl.abort();
}

async function onDeleteCurrent() {
  if (!session.history.length && !session.pageSnapshot) {
    // 空会话直接重置即可
    resetToBlank();
    return;
  }
  if (!confirm('删除当前会话？此操作不可恢复。')) return;

  if (session.id) {
    await deleteSessionById(session.id);
  }
  resetToBlank();
}

function resetToBlank() {
  session = newSessionObject();
  showWelcome();
  setPageStatus(null, '尚未读取页面');
  pageMeta.textContent = '';
  localRemove([STORE_CURRENT_KEY]);
}

async function onNewSession() {
  // 把当前 session 落盘后开新的
  if (session.history.length || session.pageSnapshot) {
    await persistCurrentSession();
  }
  session = newSessionObject();
  showWelcome();
  setPageStatus(null, '尚未读取页面');
  pageMeta.textContent = '';
  await localRemove([STORE_CURRENT_KEY]);
  // 新会话自动抓"当前活动标签页"作为新的绑定页面
  fetchCurrentPage(false).catch(() => {});
}

function showWelcome() {
  messagesEl.innerHTML = `
    <div class="welcome">
      <h2>💬 新会话</h2>
      <p>已绑定到当前活动标签页。如果不是想要的页面，先切到目标标签再点 ＋ 重新开。</p>
      <div class="suggestions">
        <button class="chip">总结这个页面</button>
        <button class="chip">提取关键信息和要点</button>
        <button class="chip">用通俗语言解释</button>
        <button class="chip">这个页面的主要观点是什么？</button>
      </div>
    </div>`;
  // 重新绑定 chip 事件
  messagesEl.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      inputEl.value = chip.textContent;
      inputEl.focus();
    });
  });
}

function toggleSending(sending) {
  sendBtn.classList.toggle('hidden', sending);
  stopBtn.classList.toggle('hidden', !sending);
  inputEl.disabled = sending;
}

// ======================================================================
// 历史抽屉
// ======================================================================
async function openHistory() {
  await renderHistoryList();
  historyOverlay.classList.remove('hidden');
}
function closeHistory() {
  historyOverlay.classList.add('hidden');
}

async function renderHistoryList() {
  const idx = await loadIndex();
  if (!idx.length) {
    historyListEl.innerHTML = '<div class="history-empty">暂无历史会话</div>';
    return;
  }
  historyListEl.innerHTML = '';
  for (const e of idx) {
    const item = document.createElement('div');
    item.className = 'history-item' + (e.id === session.id ? ' active' : '');
    item.dataset.id = e.id;

    const title = document.createElement('div');
    title.className = 'history-item-title';
    title.textContent = e.title || '(未命名)';

    const meta = document.createElement('div');
    meta.className = 'history-item-meta';
    const pageLabel = e.pageTitle || (e.pageUrl ? hostFromUrl(e.pageUrl) : '无页面');
    meta.textContent = `${pageLabel} · ${formatRelativeTime(e.updatedAt)}`;

    const del = document.createElement('button');
    del.className = 'history-item-del';
    del.textContent = '✕';
    del.title = '删除';
    del.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (!confirm('删除此会话？')) return;
      await deleteSessionById(e.id);
      if (session.id === e.id) resetToBlank();
      await renderHistoryList();
    });

    item.appendChild(title);
    item.appendChild(meta);
    item.appendChild(del);
    item.addEventListener('click', async () => {
      // 如果点的是当前 session，关闭就行
      if (e.id === session.id) {
        closeHistory();
        return;
      }
      // 切换前先把当前 session 存起来
      if (session.history.length || session.pageSnapshot) {
        await persistCurrentSession();
      }
      const data = await loadSession(e.id);
      if (!data) {
        alert('会话已丢失');
        await renderHistoryList();
        return;
      }
      loadSessionIntoUI(data);
      await localSet({ [STORE_CURRENT_KEY]: e.id });
      closeHistory();
    });
    historyListEl.appendChild(item);
  }
}

// ======================================================================
// 导入 / 导出（JSON 备份）
// ======================================================================
const BACKUP_VERSION = 1;

async function exportAllSessions() {
  try {
    const idx = await loadIndex();
    if (!idx.length) {
      alert('没有可导出的会话。');
      return;
    }
    const sessions = [];
    for (const e of idx) {
      const s = await loadSession(e.id);
      if (s) sessions.push(s);
    }
    const payload = {
      version: BACKUP_VERSION,
      app: 'pageweaver',
      exportedAt: Date.now(),
      sessionCount: sessions.length,
      sessions,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.download = `pageweaver-backup-${ts}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    alert('导出失败：' + (e.message || e));
  }
}

async function onImportFileChosen(event) {
  const file = event.target.files?.[0];
  // 重置 input 以便同一文件可被再次选择
  event.target.value = '';
  if (!file) return;

  let payload;
  try {
    const text = await file.text();
    payload = JSON.parse(text);
  } catch {
    alert('文件不是合法 JSON。');
    return;
  }

  // 向后兼容：早期备份用的是 'web-ai-assistant' 标识
  const validApps = ['pageweaver', 'web-ai-assistant'];
  if (!payload || !validApps.includes(payload.app) || !Array.isArray(payload.sessions)) {
    alert('备份文件格式不匹配。');
    return;
  }
  if (typeof payload.version === 'number' && payload.version > BACKUP_VERSION) {
    if (!confirm(`备份文件版本 ${payload.version} 高于当前支持的 ${BACKUP_VERSION}，可能不兼容。是否继续？`)) return;
  }

  const ok = confirm(
    `将导入 ${payload.sessions.length} 个会话。\n` +
    `已存在的同 id 会话：保留较新的版本（按 updatedAt 比较）。\n` +
    `继续？`
  );
  if (!ok) return;

  const idx = await loadIndex();
  let imported = 0, skipped = 0, invalid = 0;

  for (const s of payload.sessions) {
    if (!s || typeof s !== 'object' || !s.id || !Array.isArray(s.history)) {
      invalid++;
      continue;
    }
    const existing = idx.find((e) => e.id === s.id);
    const existingTs = existing?.updatedAt || 0;
    const incomingTs = s.updatedAt || 0;
    if (existing && existingTs >= incomingTs) {
      skipped++;
      continue;
    }
    await localSet({ [SESSION_PREFIX + s.id]: stripEphemeral(s) });
    const entry = {
      id: s.id,
      title: s.title || computeTitle(s),
      pageTitle: s.pageSnapshot?.metadata?.title || '',
      pageUrl: s.pageSnapshot?.metadata?.url || '',
      createdAt: s.createdAt || incomingTs,
      updatedAt: incomingTs || Date.now(),
    };
    const i = idx.findIndex((e) => e.id === s.id);
    if (i >= 0) idx[i] = entry;
    else idx.unshift(entry);
    imported++;
  }
  idx.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  await saveIndex(idx);

  const parts = [`✓ 导入 ${imported} 个会话`];
  if (skipped) parts.push(`跳过 ${skipped} 个（本地已是更新版本）`);
  if (invalid) parts.push(`忽略 ${invalid} 个无效条目`);
  alert(parts.join('，') + '。');
  await renderHistoryList();
}

function hostFromUrl(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + ' 分钟前';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + ' 小时前';
  const day = Math.floor(hr / 24);
  if (day < 7) return day + ' 天前';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function pad2(n) { return n < 10 ? '0' + n : '' + n; }

// ======================================================================
// 消息渲染
// ======================================================================
function addMessage(type, text) {
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + type;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  if (type === 'user') {
    bubble.textContent = text;
  } else {
    bubble.innerHTML = renderMarkdown(text);
  }
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
  return bubble;
}

function appendWarningRow(bubble, text) {
  const row = document.createElement('div');
  row.className = 'warn-row';
  row.textContent = text;
  const wrap = bubble.parentElement;
  if (wrap) wrap.appendChild(row);
}

// 在气泡下方追加 usage 小字（输入/输出 token、缓存命中）
function appendUsageRow(bubble, usage) {
  if (!usage) return;
  const inTok = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const outTok = usage.completion_tokens ?? usage.output_tokens ?? 0;
  // 不同 provider 字段名各异：
  //   OpenAI/OpenRouter 标准: prompt_tokens_details.cached_tokens
  //   Anthropic: cache_read_input_tokens / cache_creation_input_tokens
  //   DeepSeek: prompt_cache_hit_tokens / prompt_cache_miss_tokens
  const cached =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.cache_read_input_tokens ??
    usage.prompt_cache_hit_tokens ??
    usage.cached_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;

  const parts = [`📊 输入 ${inTok}`];
  if (cached) parts[0] += ` (缓存命中 ${cached})`;
  if (cacheWrite) parts[0] += ` (缓存写入 ${cacheWrite})`;
  parts.push(`输出 ${outTok}`);

  const row = document.createElement('div');
  row.className = 'usage-row';
  row.textContent = parts.join(' · ');
  // 挂在 bubble 的父级 .msg 下方，而不是 bubble 内（保持气泡视觉干净）
  const wrap = bubble.parentElement;
  if (wrap) wrap.appendChild(row);
}

// 用于历史消息回放：含可折叠思考区
function addAssistantMessage(content, reasoning) {
  const wrap = document.createElement('div');
  wrap.className = 'msg ai';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = renderAssistantBubble(content, reasoning, { expandThinking: false });
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
  return bubble;
}

function addTyping() {
  const wrap = document.createElement('div');
  wrap.className = 'msg ai';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
  return bubble;
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// ----------------------------------------------------------------------
// Markdown 渲染：marked 解析 + DOMPurify 防 XSS
// ----------------------------------------------------------------------
if (typeof marked !== 'undefined') {
  marked.setOptions({
    gfm: true,
    breaks: true,
    pedantic: false,
  });
}

if (typeof DOMPurify !== 'undefined') {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

function renderMarkdown(src) {
  if (!src) return '';
  if (typeof marked === 'undefined' || typeof DOMPurify === 'undefined') {
    return escapeHTML(src).replace(/\n/g, '<br>');
  }
  try {
    const html = marked.parse(src);
    return DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'rel'],
    });
  } catch (e) {
    console.warn('markdown render failed:', e);
    return escapeHTML(src).replace(/\n/g, '<br>');
  }
}

function escapeHTML(s) {
  return s.replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
}

// ======================================================================
// 构造发给 OpenRouter 的 messages（含 token 节省策略）
// 关键：保持前缀稳定（system → page → 历史 → user），让 provider 自动 prefix cache 命中
// ======================================================================
const MAX_HISTORY_MESSAGES = 12;     // 仅保留最近 12 条（约 6 轮）

function buildMessagesForAPI(userText) {
  const msgs = [{ role: 'system', content: cfg.systemPrompt }];

  if (includePageEl.checked && session.pageSnapshot) {
    const ps = session.pageSnapshot;
    const pageBlock =
      `# 当前网页信息\n` +
      `- 标题: ${ps.metadata.title}\n` +
      `- URL: ${ps.metadata.url}\n` +
      (ps.metadata.description ? `- 描述: ${ps.metadata.description}\n` : '') +
      `\n# 页面正文\n` +
      ps.content;

    if (isAnthropicModel(cfg.model)) {
      // Anthropic：必须用显式 cache_control 标记才走 ephemeral cache
      msgs.push({
        role: 'system',
        content: [
          { type: 'text', text: pageBlock, cache_control: { type: 'ephemeral' } },
        ],
      });
    } else {
      // DeepSeek / OpenAI / Gemini：自动 prefix cache，只要文本一致就命中
      msgs.push({ role: 'system', content: pageBlock });
    }
  }

  // 历史窗口：超过 N 条就丢弃最早的；系统+页面前缀仍然稳定 → 缓存可命中
  const hist = session.history.length > MAX_HISTORY_MESSAGES
    ? session.history.slice(-MAX_HISTORY_MESSAGES)
    : session.history;
  for (const m of hist) msgs.push({ role: m.role, content: m.content });

  msgs.push({ role: 'user', content: userText });
  return msgs;
}

function isAnthropicModel(modelId) {
  return typeof modelId === 'string' && modelId.startsWith('anthropic/');
}

function isDeepSeekModel(modelId) {
  return typeof modelId === 'string' && modelId.startsWith('deepseek/');
}

// 压缩页面正文：去重多空白，可省 5-12% token
function compressText(s) {
  if (!s) return '';
  return s
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')      // 行尾空白
    .replace(/\n{3,}/g, '\n\n')      // 连续 3+ 空行 → 2
    .replace(/[ \t]{2,}/g, ' ')      // 行内连续空格 → 1
    .trim();
}

// ======================================================================
// OpenRouter 流式调用 (SSE)
// ======================================================================
async function streamChat(messages, bubble, signal) {
  const headers = {
    'Authorization': `Bearer ${cfg.apiKey}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': 'https://github.com/pageweaver',
    'X-Title': 'PageWeaver',
  };

  const reqBody = {
    model: cfg.model,
    messages,
    temperature: cfg.temperature,
    stream: true,
    max_tokens: 4096,                    // 兜底防失控（多数对话用不到，长摘要也够）
    usage: { include: true },            // 让最后一帧带 token 用量与缓存命中
    // 关键：把 DeepSeek 系列模型钉到官方上游，第三方托管商（Fireworks/Together 等）
    // 大多没有 DeepSeek 官方的 prefix cache，路由漂移会让命中率归零
    provider: isDeepSeekModel(cfg.model)
      ? { order: ['DeepSeek'], allow_fallbacks: true, sort: 'price' }
      : { sort: 'price' },
  };
  // OpenRouter 「web」插件：模型可按需联网检索；详见 openrouter.ai/docs/features/web-search
  if (webSearchEl?.checked) {
    reqBody.plugins = [{ id: 'web', max_results: 5 }];
  }
  const body = JSON.stringify(reqBody);

  const resp = await fetch(OPENROUTER_URL, {
    method: 'POST', headers, body, signal,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`OpenRouter API ${resp.status}: ${errText.slice(0, 300) || resp.statusText}`);
  }

  if (!resp.body) throw new Error('响应没有 body');

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullContent = '';
  let fullReasoning = '';
  let usage = null;
  let finishReason = null;
  bubble.innerHTML = '';

  const repaint = () => {
    bubble.innerHTML = renderAssistantBubble(fullContent, fullReasoning, { expandThinking: true });
    bubble.dataset.partial = fullContent;
    bubble.dataset.reasoning = fullReasoning;
    scrollToBottom();
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const events = buffer.split('\n\n');
    buffer = events.pop() || '';

    for (const evt of events) {
      for (const line of evt.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') {
          // 调试用：把 usage 原始对象打到 Console，方便排查 cached_tokens 字段
          if (usage) console.log('[PageWeaver] usage:', JSON.stringify(usage, null, 2));
          return { content: fullContent, reasoning: fullReasoning, usage, finishReason };
        }
        if (!data) continue;
        try {
          const json = JSON.parse(data);
          // 最后一帧（或 choices 为空的 usage 帧）会带 token 用量
          if (json.usage) usage = json.usage;
          // 调试：打印 OpenRouter 选中的上游 provider（可能在顶层或 meta 字段）
          if (json.provider && !window.__loggedProvider) {
            console.log('[PageWeaver] provider:', json.provider);
            window.__loggedProvider = json.provider;
          }
          // finish_reason 通常出现在最后一帧 choices[0] 上
          const fr = json.choices?.[0]?.finish_reason;
          if (fr) finishReason = fr;
          const delta = json.choices?.[0]?.delta;
          if (!delta) continue;
          // OpenRouter 标准化字段；部分 provider 可能用 reasoning_content / thinking
          const r = delta.reasoning ?? delta.reasoning_content ?? delta.thinking;
          if (typeof r === 'string' && r.length) {
            fullReasoning += r;
            repaint();
          }
          if (typeof delta.content === 'string' && delta.content.length) {
            fullContent += delta.content;
            repaint();
          }
        } catch (e) {
          if (data.includes('OPENROUTER PROCESSING')) continue;
          console.warn('SSE parse error:', e, data);
        }
      }
    }
  }

  return { content: fullContent, reasoning: fullReasoning, usage, finishReason };
}
