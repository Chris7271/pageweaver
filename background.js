// ======================================================================
// background.js  —  Service Worker
// 职责：
//   1. 点击扩展图标 -> 打开侧边栏
//   2. 接收 sidepanel 消息 -> 在当前 Tab 注入脚本读取内容
//   3. 自动滚动加载懒加载页面后再提取
//   注意：通过 chrome.scripting.executeScript 在页面上下文执行的代码，
//        天然继承用户登录态（Cookie / localStorage / DOM），
//        所以可以读取登录后才能看到的内容。
// ======================================================================

// 安装时：让点击 action 图标自动打开 SidePanel
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('setPanelBehavior failed:', err));

  // 首次安装且没有 API key 时引导用户去配置
  chrome.storage.sync.get(['apiKey'], (result) => {
    if (!result.apiKey) {
      chrome.runtime.openOptionsPage();
    }
  });
});

// 备份：用户点击 action 时手动打开（某些 Chrome 版本需要）
chrome.action.onClicked.addListener(async (tab) => {
  try {
    await chrome.sidePanel.open({ tabId: tab.id });
  } catch (e) {
    // setPanelBehavior 已处理，忽略
  }
});

// ----------------------------------------------------------------------
// 消息路由
// ----------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.action === 'getPageContent') {
    handleGetPageContent(message.options || {})
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message || String(err) }));
    return true; // 保持消息通道开放（异步）
  }

  if (message.action === 'getCurrentTab') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs.length === 0) sendResponse({ error: '无法获取当前标签页' });
      else sendResponse({ url: tabs[0].url, title: tabs[0].title, id: tabs[0].id });
    });
    return true;
  }
});

// ----------------------------------------------------------------------
// 主流程：抓取当前 Tab 内容
// ----------------------------------------------------------------------
async function handleGetPageContent(options) {
  const { autoScroll = true, maxScrolls = 30, scrollDelay = 800 } = options;

  // 1. 拿到当前 Tab
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('找不到活动标签页');

  // 2. 受限页面拒绝（chrome:// 等无法注入）
  const restricted = /^(chrome|edge|about|chrome-extension|moz-extension):/i;
  if (restricted.test(tab.url || '')) {
    return {
      error: '无法读取浏览器内部页面',
      url: tab.url,
      title: tab.title,
    };
  }

  // 3. 如果开启自动滚动，先注入滚动函数
  if (autoScroll) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: autoScrollToLoadAll,
        args: [maxScrolls, scrollDelay],
      });
    } catch (e) {
      console.warn('自动滚动失败，继续提取已加载部分：', e);
    }
  }

  // 4. 注入提取函数
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: extractPageContent,
  });

  if (!results || !results[0]) throw new Error('脚本执行无结果');
  return {
    success: true,
    data: results[0].result,
    url: tab.url,
    title: tab.title,
  };
}

// ======================================================================
// 以下两个函数会被序列化后注入到目标网页上下文中执行。
// 它们 **不能** 引用 background.js 作用域中的任何变量。
// ======================================================================

/**
 * 自动向下滚动直到内容稳定（处理懒加载 / 无限滚动）
 */
async function autoScrollToLoadAll(maxScrolls, scrollDelay) {
  return new Promise((resolve) => {
    const originalScrollY = window.scrollY;
    let lastHeight = document.documentElement.scrollHeight;
    let stableCount = 0;
    let scrollCount = 0;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    (async () => {
      while (scrollCount < maxScrolls) {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
        document.querySelectorAll('img[loading="lazy"], img[data-src]').forEach((img) => {
          if (img.dataset && img.dataset.src && !img.src) img.src = img.dataset.src;
        });
        await sleep(scrollDelay);

        const newHeight = document.documentElement.scrollHeight;
        scrollCount++;

        if (newHeight === lastHeight) {
          stableCount++;
          if (stableCount >= 2) break;
        } else {
          stableCount = 0;
          lastHeight = newHeight;
        }
      }

      window.scrollTo({ top: originalScrollY, behavior: 'instant' });
      await sleep(100);
      resolve({ scrolled: scrollCount, finalHeight: lastHeight });
    })();
  });
}

/**
 * 提取页面主要内容（在页面上下文执行）
 * - 优先 main / article / [role=main] 等语义容器
 * - 移除 script/style/nav/footer/广告/评论/cookie 横条
 * - **DOM → Markdown 直转**：保留标题层级、列表、代码块、表格、链接
 *   让模型直接拿到结构化的输入，而不是无层级的 innerText
 * - 若 Markdown 转换为空，回退 innerText
 */
function extractPageContent() {
  // ---------------------------------
  // DOM → Markdown（轻量、就地实现，避免外部依赖）
  // ---------------------------------
  function domToMarkdown(root) {
    const out = [];
    let listDepth = 0;

    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) { // TEXT_NODE
        const t = node.textContent;
        if (t) out.push(t.replace(/\s+/g, ' '));
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();

      switch (tag) {
        case 'script': case 'style': case 'noscript':
        case 'iframe': case 'svg': case 'canvas':
          return;

        case 'h1': case 'h2': case 'h3':
        case 'h4': case 'h5': case 'h6': {
          const lvl = parseInt(tag[1], 10);
          const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
          if (text) out.push('\n\n' + '#'.repeat(lvl) + ' ' + text + '\n\n');
          return;
        }

        case 'p':
          out.push('\n\n');
          for (const c of node.childNodes) walk(c);
          out.push('\n\n');
          return;

        case 'br': out.push('  \n'); return;
        case 'hr': out.push('\n\n---\n\n'); return;

        case 'strong': case 'b':
          out.push('**');
          for (const c of node.childNodes) walk(c);
          out.push('**');
          return;

        case 'em': case 'i':
          out.push('*');
          for (const c of node.childNodes) walk(c);
          out.push('*');
          return;

        case 'del': case 's':
          out.push('~~');
          for (const c of node.childNodes) walk(c);
          out.push('~~');
          return;

        case 'code':
          if (node.parentElement && node.parentElement.tagName.toLowerCase() === 'pre') {
            out.push(node.textContent || '');
          } else {
            out.push('`' + (node.textContent || '').replace(/`/g, '') + '`');
          }
          return;

        case 'pre': {
          let lang = '';
          const code = node.querySelector('code');
          if (code) {
            const m = (code.className || '').match(/language-([\w+-]+)/);
            if (m) lang = m[1];
          }
          out.push('\n\n```' + lang + '\n' + (node.textContent || '').replace(/\n+$/, '') + '\n```\n\n');
          return;
        }

        case 'a': {
          const href = node.getAttribute('href') || '';
          const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
          if (href && text && !href.startsWith('#') && !href.startsWith('javascript:')) {
            out.push('[' + text + '](' + href + ')');
          } else if (text) {
            out.push(text);
          }
          return;
        }

        case 'img': {
          // 模型看不见图片，省 token：仅保留 alt 作为占位
          const alt = (node.getAttribute('alt') || '').trim();
          if (alt) out.push(' ![' + alt + '] ');
          return;
        }

        case 'blockquote': {
          const start = out.length;
          for (const c of node.childNodes) walk(c);
          const inner = out.splice(start).join('');
          const quoted = inner.split('\n').map((l) => l.length ? '> ' + l : '>').join('\n');
          out.push('\n\n' + quoted + '\n\n');
          return;
        }

        case 'ul': case 'ol': {
          listDepth++;
          out.push('\n');
          let i = 1;
          for (const li of node.children) {
            if (li.tagName.toLowerCase() !== 'li') continue;
            const indent = '  '.repeat(Math.max(0, listDepth - 1));
            const bullet = tag === 'ol' ? (i + '. ') : '- ';
            const start = out.length;
            for (const c of li.childNodes) walk(c);
            const itemText = out.splice(start).join('').replace(/\s+/g, ' ').trim();
            out.push(indent + bullet + itemText + '\n');
            i++;
          }
          listDepth--;
          out.push('\n');
          return;
        }

        case 'table': {
          const rows = [];
          for (const tr of node.querySelectorAll('tr')) {
            const cells = [];
            for (const c of tr.cells) {
              cells.push((c.textContent || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim());
            }
            if (cells.length) rows.push(cells);
          }
          if (!rows.length) return;
          const cols = Math.max.apply(null, rows.map((r) => r.length));
          const fill = (r) => { while (r.length < cols) r.push(''); return r; };
          const header = fill(rows[0]);
          const body = rows.slice(1).map(fill);
          out.push('\n\n');
          out.push('| ' + header.join(' | ') + ' |\n');
          out.push('| ' + Array(cols).fill('---').join(' | ') + ' |\n');
          for (const r of body) out.push('| ' + r.join(' | ') + ' |\n');
          out.push('\n\n');
          return;
        }

        default:
          for (const c of node.childNodes) walk(c);
      }
    }

    walk(root);
    return out.join('')
      .replace(/ /g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // ---------------------------------
  // 主流程
  // ---------------------------------
  const clone = document.body.cloneNode(true);

  const removeSelectors = [
    'script', 'style', 'noscript', 'iframe', 'svg', 'canvas',
    'nav', 'footer', 'aside', 'header[role="banner"]',
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    '[aria-hidden="true"]',
    '.advertisement', '.ads', '.ad', '.adsbygoogle',
    '#comments', '.comments', '.comment-list',
    '.cookie', '.cookie-banner', '.gdpr',
  ];
  removeSelectors.forEach((sel) => {
    clone.querySelectorAll(sel).forEach((el) => el.remove());
  });

  const mainEl =
    clone.querySelector('main') ||
    clone.querySelector('article') ||
    clone.querySelector('[role="main"]') ||
    clone.querySelector('#content') ||
    clone.querySelector('.content') ||
    clone.querySelector('#main') ||
    clone;

  let text = '';
  try {
    text = domToMarkdown(mainEl);
  } catch (e) {
    console.warn('domToMarkdown failed:', e);
  }
  if (!text || text.length < 80) {
    text = (mainEl.innerText || '')
      .replace(/ /g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const MAX = 40000;
  let truncated = false;
  if (text.length > MAX) {
    text = text.slice(0, MAX) + '\n\n...[内容过长，已截断]';
    truncated = true;
  }

  const meta = {
    title: document.title || '',
    url: location.href,
    description: document.querySelector('meta[name="description"]')?.content || '',
    ogTitle: document.querySelector('meta[property="og:title"]')?.content || '',
    ogDescription: document.querySelector('meta[property="og:description"]')?.content || '',
    siteName: document.querySelector('meta[property="og:site_name"]')?.content || '',
    lang: document.documentElement.lang || '',
  };

  const headings = [];
  document.querySelectorAll('h1, h2, h3').forEach((h) => {
    const t = (h.innerText || '').trim();
    if (t && t.length < 200) headings.push({ level: h.tagName, text: t });
  });

  return {
    metadata: meta,
    headings: headings.slice(0, 50),
    content: text,
    length: text.length,
    truncated,
    format: 'markdown',
  };
}
