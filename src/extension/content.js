// WebAI Agent Bridge — content script.
// Автоматизация веб-ИИ: вставка промта, отправка, ожидание и извлечение ответа.
// Поддерживает пресеты сайтов, сохранённые пользователем поля и автоопределение.

(() => {
  if (window.__DEEP_EXT_LOADED__) return;
  window.__DEEP_EXT_LOADED__ = true;

  const CANCELLED = new Set(); // id задач, помеченных к отмене

  // ---------------------------------------------------------------- пресеты
  const PRESETS = {
    'chat.deepseek.com': {
      name: 'DeepSeek',
      input: 'textarea[placeholder], textarea[name="search"], textarea',
      send: 'div[role="button"].ds-button--primary, div[role="button"][class*="ds-button--filled"][class*="ds-button--circle"]',
      responseBlock: 'div.ds-markdown.ds-assistant-message-main-content, div.ds-markdown[class*="assistant"]',
      think: 'div.ds-think-content',
      sendDisabledClass: 'ds-button--disabled',
      stabilizeMs: 2200
    },
    'www.google.com': {
      name: 'Google AI Mode',
      input: 'textarea.ITIRGe, textarea[aria-label="Задайте вопрос"], textarea[placeholder="Задайте вопрос"], textarea',
      send: 'button[data-xid="input-plate-send-button"], button[aria-label="Отправить"], button[aria-label*="Отправить"], button[aria-label*="Send"]',
      responseBlock: 'div[data-container-id="main-col"]',
      think: null,
      sendDisabledClass: null,
      stabilizeMs: 2500
    },
    'chatgpt.com': {
      name: 'ChatGPT',
      input: '#prompt-textarea, div.ProseMirror[contenteditable="true"], [data-composer-input-layout] div[contenteditable="true"], div[contenteditable="true"][role="textbox"]',
      send: 'button[aria-label="Send"], button[data-testid="send-button"], button[type="submit"]',
      responseBlock: '[data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .markdown',
      think: null,
      stabilizeMs: 2200
    },
    'chat.openai.com': { name: 'ChatGPT', input: '#prompt-textarea, div.ProseMirror[contenteditable="true"], [data-composer-input-layout] div[contenteditable="true"], div[contenteditable="true"][role="textbox"]', send: 'button[aria-label="Send"], button[data-testid="send-button"], button[type="submit"]', responseBlock: '[data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .markdown', think: null, stabilizeMs: 2200 },
    'claude.ai': {
      name: 'Claude',
      input: 'div[contenteditable="true"].ProseMirror, div[contenteditable="true"]',
      send: 'button[aria-label="Send message"], button[aria-label*="Send"], button[aria-label*="Отправить"]',
      responseBlock: '[data-testid="assistant-message"], div.font-claude-message, div[data-is-streaming]',
      think: null,
      stabilizeMs: 2200
    },
    'gemini.google.com': {
      name: 'Gemini',
      input: 'rich-textarea .ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"]',
      send: 'button.send-button, button[aria-label*="Send"], button[aria-label*="Отправить"], button[mattooltip*="Send"]',
      responseBlock: 'message-content, .model-response-text, model-response .markdown',
      think: null,
      stabilizeMs: 2500
    },
    'www.kimi.com': {
      name: 'Kimi',
      input: 'textarea, [contenteditable="true"]',
      send: 'button[class*="send"], div[class*="send-button"], button[aria-label*="Send"]',
      responseBlock: '.markdown-body, [class*="assistant"], [class*="segment-agent-response"]',
      think: null,
      stabilizeMs: 2200
    },
    'kimi.moonshot.cn': { name: 'Kimi', input: 'textarea, [contenteditable="true"]', send: 'button[class*="send"], div[class*="send-button"]', responseBlock: '.markdown-body, [class*="assistant"]', think: null, stabilizeMs: 2200 },
    'grok.com': {
      name: 'Grok',
      input: 'textarea, [contenteditable="true"]',
      send: 'button[aria-label*="Send"], button[type="submit"], button[class*="send"]',
      responseBlock: '.message-bubble, [class*="assistant"], [class*="response"]',
      think: null,
      stabilizeMs: 2200
    },
    'chat.qwen.ai': {
      name: 'Qwen',
      input: 'textarea#chat-input, textarea, [contenteditable="true"]',
      send: 'button#send-message-button, div[role="button"][class*="send"], button[class*="send"]',
      responseBlock: '.markdown-body, [class*="assistant"]',
      think: null,
      stabilizeMs: 2200
    },
    'poe.com': {
      name: 'Poe',
      input: 'textarea[enterkeyhint], textarea, [contenteditable="true"]',
      send: 'button[class*="sendButton"], button[aria-label="Send"], button[class*="send"]',
      responseBlock: '[class*="Markdown_markdownContainer"], [class*="Markdown"]',
      think: null,
      stabilizeMs: 2200
    }
  };

  function presetFor(origin) {
    try {
      const host = new URL(origin).hostname.replace(/^www\./, '');
      for (const key of Object.keys(PRESETS)) {
        if (key.replace(/^www\./, '') === host) return PRESETS[key];
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  // --------------------------------------------------------- утилиты DOM
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 15 || r.height < 8) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden';
  }

  function cssTag(el) { return el.tagName.toLowerCase(); }

  function looksHashed(c) {
    // _27c9245, d96f2d2a, _63c77b1 — хэш-классы билдеров, их в селектор не включаем
    return /^_?[0-9a-f]{5,}$/i.test(c) || /^[a-z]{1,3}[0-9]{4,}[a-z0-9]*$/i.test(c);
  }

  function uniqueIn(doc, sel) {
    try {
      return doc.querySelectorAll(sel).length === 1;
    } catch (e) { return false; }
  }

  // Строим максимально устойчивый CSS-селектор для элемента
  function buildSelector(el) {
    if (el.id) {
      const sel = '#' + CSS.escape(el.id);
      if (uniqueIn(document, sel)) return sel;
    }
    const attrs = ['data-testid', 'name', 'aria-label', 'placeholder', 'title'];
    for (const a of attrs) {
      const v = el.getAttribute(a);
      if (v && v.length < 80) {
        const sel = `${cssTag(el)}[${a}="${v.replace(/"/g, '\\"')}"]`;
        if (uniqueIn(document, sel)) return sel;
      }
    }
    const path = [];
    let cur = el;
    for (let depth = 0; cur && cur !== document.body && depth < 7; depth++) {
      let part = cssTag(cur);
      const classes = [...cur.classList].filter((c) => !looksHashed(c)).slice(0, 3);
      if (classes.length) part += classes.map((c) => '.' + CSS.escape(c)).join('');
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      path.unshift(part);
      const sel = path.join(' > ');
      if (uniqueIn(document, sel)) return sel;
      cur = cur.parentElement;
    }
    return path.join(' > ');
  }

  // --------------------------------------------------- автоопределение полей
  function findInputHeuristic() {
    const els = [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')]
      .filter(visible);
    if (!els.length) return null;
    // самое нижнее и крупное поле на странице
    els.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.bottom + rb.width) - (ra.bottom + ra.width);
    });
    return els[0];
  }

  function findSendHeuristic(input) {
    const all = [...document.querySelectorAll('button, [role="button"]')].filter(visible);
    const score = (el) => {
      const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).toLowerCase();
      const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
      const tid = (el.getAttribute('data-testid') || '').toLowerCase();
      if (/send|submit|отправ|发送/.test(label + ' ' + cls + ' ' + tid)) return 3;
      if (el.type === 'submit') return 2;
      return 0;
    };
    let best = null, bestScore = 0;
    for (const el of all) {
      const s = score(el);
      if (s > bestScore) { best = el; bestScore = s; }
    }
    if (best) return best;
    if (!input) return null;
    // ближайшая кнопка-«кругляш» рядом с полем
    const near = all.filter((el) => {
      const r = el.getBoundingClientRect(), ir = input.getBoundingClientRect();
      return Math.abs(r.top - ir.top) < 120 && r.left > ir.left - 30;
    });
    return near.length ? near[near.length - 1] : null;
  }

  const RESPONSE_HINT_SEL = '.markdown, [class*="markdown"], [data-message-author-role="assistant"], '
    + '[class*="message-content"], [class*="response"], [class*="assistant"], [class*="answer"]';

  function responseCandidates() {
    return [...document.querySelectorAll(RESPONSE_HINT_SEL)];
  }

  // ------------------------------------------------------------- конфигурация
  async function getSavedConfig(origin) {
    try {
      const key = 'site:' + origin;
      const st = await chrome.storage.local.get(key);
      return st[key] || null;
    } catch (e) { return null; }
  }

  async function resolveConfig(taskCfg, origin) {
    const saved = await getSavedConfig(origin);
    const preset = presetFor(origin);
    const cfg = {
      input: null, send: null, responseBlock: null, think: null,
      sendDisabledClass: null, stabilizeMs: 2200, maxWaitMs: 300000
    };
    const order = [taskCfg, saved, preset];
    for (const src of order) {
      if (!src) continue;
      for (const k of ['input', 'send', 'responseBlock', 'think', 'sendDisabledClass']) {
        if (!cfg[k] && typeof src[k] === 'string' && src[k]) cfg[k] = src[k];
      }
      if (src.stabilizeMs && cfg.stabilizeMs === 2200) cfg.stabilizeMs = src.stabilizeMs;
    }
    return cfg;
  }

  // --------------------------------------------------------------- ввод текста
  function normText(s) { return String(s || '').replace(/\r/g, '').replace(/\u00a0/g, ' '); }

  function contentProbeOk(cur, text) {
    const probe = normText(text);
    if (probe.length <= 40) return cur.includes(probe);
    return cur.includes(probe.slice(0, 100)) && cur.includes(probe.slice(-100));
  }

  function fieldHasText(el, text) {
    const cur = (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')
      ? normText(el.value)
      : normText(el.innerText || el.textContent || '');
    if (cur.length < Math.min(normText(text).length, 40)) return false;
    return contentProbeOk(cur, text);
  }

  // Вставка текста с сохранением переносов и отступов (важно для python-кода).
  // Порядок: нативный setter (textarea/input) → синтетический paste (contenteditable —
  // редактор сам раскладывает \n по абзацам) → execCommand insertText → построчно.
  function setInputText(el, text) {
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    try { document.execCommand('selectAll', false, null); } catch (e) { /* ignore */ }
    try { document.execCommand('delete', false, null); } catch (e) { /* ignore */ }
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch (e) { /* ignore */ }
    if (!fieldHasText(el, text)) {
      try { document.execCommand('insertText', false, text); } catch (e) { /* ignore */ }
      if (!fieldHasText(el, text)) {
        try { document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); } catch (e) { /* ignore */ }
        const lines = String(text).split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (i > 0) { try { document.execCommand('insertParagraph', false, null); } catch (e) { /* ignore */ } }
          if (lines[i]) { try { document.execCommand('insertText', false, lines[i]); } catch (e) { /* ignore */ } }
        }
      }
    }
    try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* ignore */ }
  }

  function clickEl(el) {
    const opts = { bubbles: true, cancelable: true, view: window };
    try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch (e) { /* ignore */ }
    try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch (e) { /* ignore */ }
    try { el.dispatchEvent(new PointerEvent('pointerup', opts)); } catch (e) { /* ignore */ }
    try { el.dispatchEvent(new MouseEvent('mouseup', opts)); } catch (e) { /* ignore */ }
    el.click();
  }

  function sendEnabled(cfg, btn) {
    if (!btn || !visible(btn)) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    if (cfg.sendDisabledClass && btn.classList.contains(cfg.sendDisabledClass)) return false;
    const offParent = btn.closest('[aria-disabled="true"]');
    if (offParent) return false;
    return true;
  }

  function pressEnter(el) {
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  // ------------------------------------------------------------- извлечение ответа

  // дешёвая проверка «видимости» без getComputedStyle — он дорого стоит на горячем пути
  function cheapVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width > 15 && r.height > 8;
  }

  function lastVisibleFrom(list) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (cheapVisible(list[i])) return list[i];
    }
    return null;
  }

  function resolveBlock(cfg) {
    // приоритет: селектор конфига → эвристика; ищем с конца (последний ответ — самый свежий)
    if (cfg.responseBlock) {
      try { const b = lastVisibleFrom([...document.querySelectorAll(cfg.responseBlock)]); if (b) return b; } catch (e) { /* ignore */ }
    }
    try { const b = lastVisibleFrom(responseCandidates()); if (b) return b; } catch (e) { /* ignore */ }
    return null;
  }

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS']);
  const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'HR', 'SECTION', 'ARTICLE',
    'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD', 'HEADER', 'FOOTER', 'MAIN']);

  function hiddenInline(el) {
    if (el.hidden) return true;
    const st = el.getAttribute && el.getAttribute('style');
    return !!(st && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(st));
  }

  // Кнопки интерфейса чата («Копировать», «Скачать»…) — обычно div[role="button"],
  // а не <button>; в текст ответа им нечего делать.
  function isUiButton(el) {
    if (el.tagName === 'BUTTON') return true;
    return !!(el.getAttribute && el.getAttribute('role') === 'button');
  }

  // Google AI Mode кладёт внутрь ответа UI-обвязку: тултипы (aria-hidden),
  // тосты «Скопировано…» (aria-live), кнопки фидбека, дисклеймеры код-блока.
  // На DeepSeek такого нет — фильтр применяем ТОЛЬКО на Google.
  const GOOGLE_UI_PHRASES = new Set([
    'Хороший ответ', 'Плохой ответ', 'Поделиться',
    'Скопировать', 'Копировать', 'Скопировано',
    'Скопировать код в буфер обмена', 'Скопировано в буфер обмена',
    'Не удалось скопировать',
    'Не удалось скопировать данные в буфер обмена. Повторите попытку позже.',
    'Используйте код с осторожностью.', 'Используйте код с осторожностью',
    'Об этом ответе', 'Дополнительно',
    'В ответах искусственного интеллекта могут быть ошибки. Подробнее…',
    'В ответах искусственного интеллекта могут быть ошибки. Подробнее...'
  ]);
  function isGoogleUiNoise(el) {
    try {
      if (el.getAttribute) {
        if (el.getAttribute('aria-hidden') === 'true') return true;
        if (el.hasAttribute('aria-live')) return true;
        const role = (el.getAttribute('role') || '').toLowerCase();
        if (role === 'tooltip' || role === 'status' || role === 'alert' || role === 'progressbar' || role === 'dialog') return true;
        const al = (el.getAttribute('aria-label') || '').toLowerCase();
        if (al && /(скопир|копир|подел|микрофон|хорош|плох|copy|share|feedback)/.test(al)) return true;
      }
      const cls = typeof el.className === 'string' ? el.className : '';
      if (cls && /(tooltip|toast|feedback|disclaimer|snackbar|clipboard|share)/i.test(cls)) return true;
      if (el.id && /^fbproxy/i.test(el.id)) return true;
      // Лист с «служебным» текстом: кнопки-обманки, дисклеймеры код-блока.
      if (!el.children || el.children.length === 0) {
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && GOOGLE_UI_PHRASES.has(t)) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function stripButtonsClone(node) {
    let c;
    try { c = node.cloneNode(true); } catch (e) { return String(node.textContent || '').trim(); }
    try { c.querySelectorAll('button,[role="button"]').forEach((n) => n.remove()); } catch (e) { /* ignore */ }
    return (c.textContent || '').trim();
  }

  // Текст кода из pre: строки могут быть отдельными элементами-спанами БЕЗ \n
  // между ними — тогда склеиваем их переносами. Отступы не трогаем.
  function preCodeText(pre) {
    let t = pre.textContent || '';
    if (!t.includes('\n') && pre.children.length > 1) {
      t = [...pre.children].map((c) => String(c.textContent || '').replace(/\n+$/, '')).join('\n');
    }
    return t.replace(/\r/g, '').replace(/^\n+/, '').replace(/\n+$/, '');
  }

  function langToken(t) {
    // подпись языка код-блока: короткий токен без пробелов
    return t && t.length <= 12 && /^[a-zA-Z0-9+#._-]+$/.test(t) ? t.toLowerCase() : '';
  }

  // Язык для «голого» pre: ищем подпись в предыдущих соседях (заголовок код-блока)
  function codeLangNear(pre) {
    let node = pre.previousElementSibling;
    for (let hops = 0; node && hops < 2; hops++) {
      const lang = langToken(stripButtonsClone(node));
      if (lang) return lang;
      node = node.previousElementSibling;
    }
    return '';
  }

  // Код-блок чатов (DeepSeek и др.) — DOM-компонент: обёртка, среди ПРЯМЫХ детей
  // которой ровно один pre и есть кнопки. Реконструируем fenced-блок ```lang…```,
  // иначе клиент не находит ```agent и не выполняет действия ИИ.
  function codeComponentText(el) {
    if (el.tagName !== 'DIV') return null;
    const kids = el.children;
    let preIdx = -1, preCount = 0;
    for (let i = 0; i < kids.length; i++) {
      if (kids[i].tagName === 'PRE') { preCount++; preIdx = i; if (preCount > 1) return null; }
    }
    if (preCount !== 1) return null;
    let hasBtn = false;
    try { hasBtn = !!el.querySelector('button,[role="button"]'); } catch (e) { /* ignore */ }
    if (!hasBtn) return null;
    let lang = '';
    for (let i = 0; i < kids.length && !lang; i++) {
      if (i === preIdx) continue;
      lang = langToken(stripButtonsClone(kids[i]));
    }
    return '\n```' + lang + '\n' + preCodeText(kids[preIdx]) + '\n```\n';
  }

  // Извлечение текста БЕЗ innerText, layout-чтений и клонирования в DOM.
  // Раньше здесь при КАЖДОЙ мутации стрима клон ответа вставлялся в body —
  // вставка сама порождала мутации → бесконечный цикл → вкладка «не отвечает».
  // textContent-обход дёшев и сохраняет переносы и отступы кода как есть (python!).
  function extractNode(node, thinkSel, out) {
    if (node.nodeType === Node.TEXT_NODE) { out.push(node.nodeValue || ''); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node;
    if (SKIP_TAGS.has(el.tagName)) return;
    if (isUiButton(el)) return;
    if (typeof isGoogleSearch === 'function' && isGoogleSearch() && isGoogleUiNoise(el)) return;
    if (thinkSel) { try { if (el.matches(thinkSel)) return; } catch (e) { /* ignore */ } }
    if (hiddenInline(el)) return;
    if (el.tagName === 'BR') { out.push('\n'); return; }
    const comp = codeComponentText(el);
    if (comp !== null) { out.push(comp); return; }
    if (el.tagName === 'PRE') { out.push('\n```' + codeLangNear(el) + '\n' + preCodeText(el) + '\n```\n'); return; }
    const block = BLOCK_TAGS.has(el.tagName);
    if (block) out.push('\n');
    for (const ch of el.childNodes) extractNode(ch, thinkSel, out);
    if (el.tagName === 'TD' || el.tagName === 'TH') out.push('\t');
    else if (block) out.push('\n');
  }

  function extractText(el, thinkSel) {
    if (!el) return '';
    const out = [];
    for (const ch of el.childNodes) extractNode(ch, thinkSel, out);
    // обрезаем только края целого текста; отступы внутри строк не трогаем
    return out.join('').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '');
  }

  function extract(cfg) {
    return extractText(resolveBlock(cfg), cfg.think);
  }

  function extractCount(cfg) {
    if (cfg.responseBlock) {
      try { return document.querySelectorAll(cfg.responseBlock).length; } catch (e) { /* ignore */ }
    }
    return responseCandidates().length;
  }

  // ------------------------------------------------------------- прогон задачи
  // Конфиг и поле последней задачи — чтобы при отмене уметь нажать «стоп»
  // генерации (у сайтов он на месте кнопки отправки).
  let lastTaskCfg = null;
  let lastTaskInput = null;

  function inputHasText(el) {
    if (!el || !el.isConnected) return false;
    const t = (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')
      ? String(el.value || '')
      : String(el.innerText || el.textContent || '');
    return t.trim().length > 0;
  }

  // «Оборвать» ИИ: клик по кнопке отправки/остановки. Если промт ещё лежит
  // в поле (отправка не прошла), кнопка = «отправить» — кликать нельзя,
  // иначе уйдёт новый запрос вместо остановки.
  function interruptGeneration() {
    try {
      const cfg = lastTaskCfg;
      if (inputHasText(lastTaskInput)) {
        return { clicked: false, reason: 'промт ещё в поле — генерация не идёт, останавливать нечего' };
      }
      let btn = null;
      if (cfg && cfg.send) { try { btn = document.querySelector(cfg.send); } catch (e) { /* ignore */ } }
      if (!btn || !visible(btn)) btn = findSendHeuristic(lastTaskInput || findInputHeuristic());
      if (btn && visible(btn) && !btn.disabled) {
        clickEl(btn);
        return { clicked: true };
      }
      return { clicked: false, reason: 'кнопка остановки не найдена' };
    } catch (e) {
      return { clicked: false, reason: String(e && e.message || e) };
    }
  }

  async function runTask(task) {
    const cfg = await resolveConfig(task.config, task.origin || location.origin);
    CANCELLED.delete(task.id);
    const isCancelled = () => CANCELLED.has(task.id);
    lastTaskCfg = cfg;

    // 1. поле ввода
    let input = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      if (isCancelled()) return { ok: false, error: 'отменено' };
      if (cfg.input) {
        const el = document.querySelector(cfg.input);
        if (el && visible(el)) { input = el; break; }
      }
      input = findInputHeuristic();
      if (input) break;
      await sleep(250);
    }
    if (!input) {
      return { ok: false, error: 'поле ввода не найдено (возможно, нужно войти в аккаунт или обновить селекторы через popup «Настроить поля»)' };
    }
    lastTaskInput = input;

    // 2. снимок "до" — чтобы отличить новый ответ от старого
    const baselineText = extract(cfg);
    const baselineCount = extractCount(cfg);

    // 3. ввод текста
    try { input.scrollIntoView({ block: 'center' }); } catch (e) { /* ignore */ }
    input.focus();
    await sleep(120);
    setInputText(input, task.prompt);
    await sleep(300);
    // проверяем, что текст реально попал в поле (для многострочных промтов критично)
    if (!fieldHasText(input, task.prompt)) {
      setInputText(input, task.prompt);
      await sleep(300);
      if (!fieldHasText(input, task.prompt)) {
        return { ok: false, error: 'текст не попал в поле ввода (селектор поля неверный? настройте поля через popup «Настроить поля»)' };
      }
    }

    // 4. ждём активации кнопки отправки
    const sendSel = cfg.send;
    let btn = null;
    const t1 = Date.now();
    while (Date.now() - t1 < 8000) {
      if (isCancelled()) return { ok: false, error: 'отменено' };
      btn = sendSel ? document.querySelector(sendSel) : findSendHeuristic(input);
      if (!btn || !visible(btn)) btn = findSendHeuristic(input);
      if (btn && sendEnabled(cfg, btn)) break;
      btn = null;
      await sleep(150);
    }
    if (!btn) {
      return { ok: false, error: 'кнопка отправки не найдена или заблокирована (текст не попал в поле? проверьте селекторы)' };
    }
    clickEl(btn);

    // если сайт не среагировал на клик (текст остался в поле) — жмём Enter
    await sleep(1200);
    const typed = (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT')
      ? String(input.value || '')
      : String(input.innerText || input.textContent || '');
    const promptHead = String(task.prompt || '').slice(0, 20);
    if (promptHead && typed.includes(promptHead)) {
      pressEnter(input);
      clickEl(btn);
    }

    // 5. ожидание завершения генерации: стабилизация текста ответа.
    // Только интервал: MutationObserver на весь документ при стриминге (мутация на
    // каждый токен) вешал вкладку. Все операции внутри — дешёвые, без layout-чтений.
    let lastText = '', lastChange = Date.now(), sawNew = false;
    const start = Date.now();
    const maxWait = task.maxWaitMs || cfg.maxWaitMs || 300000;
    const stab = cfg.stabilizeMs || 2200;
    let lastProgressAt = 0;

    return await new Promise((resolve) => {
      const finish = (result) => { clearInterval(timer); resolve(result); };
      const timer = setInterval(() => {
        if (isCancelled()) return finish({ ok: false, error: 'отменено' });
        const t = extract(cfg);
        const cnt = extractCount(cfg);
        if (t !== lastText) {
          lastText = t;
          lastChange = Date.now();
        }
        const newBlock = cnt > baselineCount;
        if (!sawNew && ((t && t !== baselineText) || newBlock)) sawNew = true;

        if (sawNew && lastText) {
          const idle = Date.now() - lastChange;
          if (Date.now() - lastProgressAt > 1000) {
            lastProgressAt = Date.now();
            try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_PROGRESS', id: task.id, text: lastText }); } catch (e) { /* ignore */ }
          }
          if (idle >= stab && Date.now() - start > 2500) {
            finish({ ok: true, text: lastText });
            return;
          }
        }
        if (Date.now() - start > maxWait) {
          if (lastText) finish({ ok: true, text: lastText, warning: 'истекло время ожидания, возвращён частичный ответ' });
          else finish({ ok: false, error: 'таймаут ожидания ответа ИИ (' + Math.round(maxWait / 1000) + ' c) — ответ так и не появился' });
        }
      }, 400);
    });
  }

  // --------------------------------------------------------- выбор полей (picker)
  let pick = null;

  function startPicker() {
    if (pick) return;
    const steps = [
      { key: 'input', title: 'Шаг 1/3 — поле ввода промта', hint: 'куда вы обычно печатаете сообщение' },
      { key: 'send', title: 'Шаг 2/3 — кнопка отправки', hint: 'стрелка/кнопка, которой отправляют сообщение' },
      { key: 'responseBlock', title: 'Шаг 3/3 — контейнер ответа ИИ', hint: 'кликните на текст последнего ответа ИИ' }
    ];
    pick = { steps, idx: 0, values: {} };

    const banner = document.createElement('div');
    banner.id = 'deep-ext-pick-banner';
    banner.innerHTML = '<span class="deep-ext-step"></span><span class="deep-ext-text"></span>'
      + '<span class="deep-ext-hint"></span><button class="deep-ext-btn">Отмена (Esc)</button>';
    document.documentElement.appendChild(banner);
    banner.querySelector('.deep-ext-btn').addEventListener('click', stopPicker);
    renderStep();

    const hl = document.createElement('div');
    hl.id = 'deep-ext-pick-highlight';
    hl.style.display = 'none';
    document.documentElement.appendChild(hl);

    const lbl = document.createElement('div');
    lbl.id = 'deep-ext-pick-label';
    lbl.style.display = 'none';
    document.documentElement.appendChild(lbl);

    document.addEventListener('mousemove', onHover, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  }

  function renderStep() {
    const banner = document.getElementById('deep-ext-pick-banner');
    const s = pick.steps[pick.idx];
    banner.querySelector('.deep-ext-step').textContent = s.title;
    banner.querySelector('.deep-ext-hint').textContent = s.hint;
  }

  function onHover(e) {
    if (!pick) return;
    const el = e.target;
    if (!el || el.closest('#deep-ext-pick-banner')) return;
    const hl = document.getElementById('deep-ext-pick-highlight');
    const lbl = document.getElementById('deep-ext-pick-label');
    const r = el.getBoundingClientRect();
    hl.style.display = 'block';
    hl.style.left = r.left + 'px'; hl.style.top = r.top + 'px';
    hl.style.width = r.width + 'px'; hl.style.height = r.height + 'px';
    lbl.style.display = 'block';
    lbl.textContent = buildSelector(el);
    lbl.style.left = Math.min(r.left, window.innerWidth - 260) + 'px';
    lbl.style.top = Math.max(r.top - 22, 0) + 'px';
  }

  function onClick(e) {
    if (!pick) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.target;
    if (!el || el.closest('#deep-ext-pick-banner')) return;
    const step = pick.steps[pick.idx];
    pick.values[step.key] = buildSelector(el);
    pick.idx++;
    if (pick.idx < pick.steps.length) { renderStep(); return; }
    finishPicker();
  }

  function onKey(e) {
    if (!pick) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); stopPicker(); }
  }

  function stopPicker() {
    if (!pick) return;
    pick = null;
    ['deep-ext-pick-banner', 'deep-ext-pick-highlight', 'deep-ext-pick-label'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.remove();
    });
    document.removeEventListener('mousemove', onHover, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
  }

  async function finishPicker() {
    const origin = location.origin;
    const values = { ...pick.values };
    stopPicker();
    try {
      await chrome.storage.local.set({ ['site:' + origin]: values });
      toast('Поля для ' + origin + ' сохранены. Теперь можно запускать задачи из клиента.', false);
    } catch (e) {
      toast('Не удалось сохранить: ' + e.message, true);
    }
  }

  function toast(msg, isError) {
    const t = document.createElement('div');
    t.id = 'deep-ext-toast';
    if (isError) t.classList.add('deep-ext-toast-error');
    t.textContent = msg;
    document.documentElement.appendChild(t);
    setTimeout(() => t.remove(), 6000);
  }

  // ---------------------------------------------------- наблюдение за чатом (bridge)
  // Периодически (2-3 c) смотрим DOM чата:
  //  - новые сообщения пользователя → сообщаем на WS (chat-user)
  //  - стабилизировавшийся последний ответ ИИ → отдаём как chat-ai
  //  - по команде chat-inject печатаем текст в поле и жмём отправить.
  // Работает независимо от popup: достаточно открытой вкладки ИИ.
  const chatState = { enabled: false, origin: location.origin, lastUserText: '', lastAiText: '', lastAiCount: 0, timerId: 0, cfg: null };

  async function chatSnapshot(cfg) {
    // последний ответ ИИ и общее число блоков ответа (для детекта новых)
    if (!cfg.responseBlock) return { text: '', count: 0 };
    let nodes = [];
    try { nodes = [...document.querySelectorAll(cfg.responseBlock)]; } catch (e) { return { text: '', count: 0 }; }
    const visibleNodes = nodes.filter(cheapVisible);
    const last = visibleNodes.length ? visibleNodes[visibleNodes.length - 1] : null;
    const text = last ? extractText(last, cfg.think) : '';
    return { text, count: visibleNodes.length };
  }

  function lastUserMessageText() {
    // ищем последнее сообщение пользователя в DOM чата (эвристика для разных сайтов)
    const userSel = [
      '[data-user-message-bubble]',
      '[data-message-author-role="user"]',
      '.ds-user-message',
      'div[class*="user-message"]',
      'div[class*="UserMessage"]',
      '[class*="human"]'
    ];
    for (const sel of userSel) {
      let els = [];
      try { els = [...document.querySelectorAll(sel)]; } catch (e) { continue; }
      const vis = els.filter(cheapVisible);
      if (vis.length) {
        const el = vis[vis.length - 1];
        return extractText(el, null).trim();
      }
    }
    return '';
  }

  // --------------------------------------------------- кнопка JSN (Google)
  // Дубликат действия «Исправление ответа ИИ на JSON»: появляется рядом с
  // кнопкой отправки ТОЛЬКО при включённом наблюдении на Google AI Mode.
  const JSON_FIX_TEXT = 'ты это списываешь в `команда`, когда я прошу выполнять это в БЛОКЕ ```agent';

  function isGoogleSearch() {
    try {
      const host = location.hostname.replace(/^www\./, '');
      return host === 'google.com' && location.pathname.startsWith('/search');
    } catch (e) { return false; }
  }

  // Кнопка микрофона в Google AI Mode — она видна всегда, но агенту не нужна.
  // При включённом наблюдении скрываем её и на её место ставим JSN.
  function findMicButton() {
    return document.querySelector('button[aria-label="Микрофон"], button[data-xid="h4gG8"]');
  }

  function ensureJsonFixButton() {
    if (!isGoogleSearch()) return;
    if (!chatState.enabled) return;
    const mic = findMicButton();
    if (!mic) return;
    const wrap = mic.parentElement;
    if (!wrap) return;
    let b = document.getElementById('deep-ext-jsonfix-btn');
    if (!b) {
      b = document.createElement('button');
      b.id = 'deep-ext-jsonfix-btn';
      b.type = 'button';
      b.textContent = 'JSN';
      b.title = 'Исправление ответа ИИ на JSON';
      b.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        // то же действие, что и кнопка в popup
        injectToChat(JSON_FIX_TEXT);
      });
    }
    // микрофон не показываем; JSN — ровно на его месте
    if (mic.style.display !== 'none') mic.style.display = 'none';
    if (b.parentElement !== wrap || b.nextSibling !== mic) {
      wrap.insertBefore(b, mic);
    }
  }

  function removeJsonFixButton() {
    try { const b = document.getElementById('deep-ext-jsonfix-btn'); if (b) b.remove(); } catch (e) { /* ignore */ }
    // возвращаем микрофон на место
    try { const mic = findMicButton(); if (mic) mic.style.display = ''; } catch (e) { /* ignore */ }
  }

  function startChatWatch() {
    chatState.enabled = true;
    // всегда: если окна лога нет — создаём его (например, после закрытия крестиком)
    logHidden = false;
    if (!logPanel) logPanelMake();
    logSetStatus(true);
    // кнопка JSN на Google: показать сразу и повторно (поле может дорисоваться)
    ensureJsonFixButton();
    setTimeout(ensureJsonFixButton, 1200);
    if (chatState.timerId) {
      logAdd('info', 'наблюдение уже активно');
      return;
    }
    logAdd('ok', 'наблюдение запущено: ' + location.hostname);
    termHidden = false;
    termMake();
    // сдвигаем чат влево только теперь, при активном наблюдении
    try { if (typeof window.__deepExtShiftOn === 'function') window.__deepExtShiftOn(); } catch (e) { /* ignore */ }
    if (!chatState.cfg) {
      resolveConfig(null, location.origin).then((c) => { chatState.cfg = c; });
    }
    try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_CHAT_STATE', origin: location.origin }).catch(() => {}); } catch (e) { /* ignore */ }
    // автозапуск: сообщаем background, чтобы кнопка в popup знала, что уже слушаем
    try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_WATCH_STARTED' }).catch(() => {}); } catch (e) { /* ignore */ }
    chatState.timerId = setInterval(chatTick, 2500);
    chatTick();
  }

  function stopChatWatch() {
    chatState.enabled = false;
    if (chatState.timerId) { clearInterval(chatState.timerId); chatState.timerId = 0; }
    removeJsonFixButton();
    logAdd('warn', 'наблюдение остановлено');
    logSetStatus(false);
    // При выключении наблюдения скрываем обе панели (лог и терминал)
    try { hideLogPanel(); } catch (e) { /* ignore */ }
    try { if (termPanel) { termPanel.remove(); termPanel = null; termBody = null; } termHidden = true; } catch (e) { /* ignore */ }
    // и возвращаем чат DeepSeek на стандартное место
    try { if (typeof window.__deepExtShiftOff === 'function') window.__deepExtShiftOff(); } catch (e) { /* ignore */ }
  }

  // для автозапуска из хвоста файла (вне IIFE)
  window.__deepExtStartWatch = startChatWatch;

  let chatTickBusy = false;
  // Извлекаем только «say» из ```agent-блока — подробности выполнения
  // увидим в результатах (toolResult), чтобы не дублировать команды в логе.
  function extractAgentSay(text) {
    const re = /```[ \t]*([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const lang = (m[1] || '').toLowerCase();
      if (lang && lang !== 'agent' && lang !== 'json') continue;
      let obj;
      try { obj = JSON.parse(m[2].trim()); } catch (e) { continue; }
      if (!obj || typeof obj !== 'object') continue;
      if (obj.say) return String(obj.say);
      // если say нет, а действия есть — покажем хотя бы их названия кратко
      const actions = Array.isArray(obj.actions) ? obj.actions : (obj.tool ? [obj] : []);
      if (actions.length) {
        return 'выполняю: ' + actions.map((a) => String(a.tool || '?')).join(', ');
      }
    }
    return '';
  }

  // Google AI Mode отдаёт подпись языка отдельным блоком ПЕРЕД забором:
  //   agent\n\n```\n{...}\n```
  // Из-за этого /```agent/ не срабатывает, и в лог попадает весь текст ответа.
  // Склеиваем подпись с забором — только для Google, DeepSeek не трогаем.
  const GOOGLE_LANG_TOKENS = new Set(['agent','json','python','py','js','javascript','ts','typescript','bash','sh','shell','html','css','sql','go','rust','java','c','cpp','c++','c#','csharp','ruby','php','yaml','yml','xml','text','plaintext','diff','ini','toml','kotlin','swift','scala','perl','lua','r','matlab','powershell','dockerfile','makefile','http','dart','elixir','erlang','haskell','clojure','julia','proto','graphql','markdown','md','csv','latex','tex','terraform','hcl','zig','nim']);
  function normalizeGoogleFences(s) {
    let t = String(s);
    t = t.replace(/(^|\n)[ \t]*([A-Za-z0-9+#._-]{1,12})[ \t]*\n+[ \t]*```[ \t]*\n/g,
      (m, p1, lang) => (GOOGLE_LANG_TOKENS.has(lang.toLowerCase()) ? p1 + '```' + lang.toLowerCase() + '\n' : m));
    t = t.replace(/(^|\n)[ \t]*([A-Za-z0-9+#._-]{1,12})[ \t]*\n+[ \t]*```([A-Za-z0-9+#._-]+)[ \t]*\n/g,
      (m, p1, lang) => (GOOGLE_LANG_TOKENS.has(lang.toLowerCase()) ? p1 + '```' + lang.toLowerCase() + '\n' : m));
    return t;
  }

  async function chatTick() {
    if (!chatState.enabled || chatTickBusy) return;
    chatTickBusy = true;
    try {
      // Google может перерисовать input plate — кнопку JSN восстанавливаем
      if (isGoogleSearch()) ensureJsonFixButton();
      if (!chatState.cfg) chatState.cfg = await resolveConfig(null, location.origin);
      const cfg = chatState.cfg;
      // пользователь: новое сообщение → шлём в клиент (только если изменилось)
      const u = lastUserMessageText();
      if (u && u !== chatState.lastUserText && u.length > 0) {
        chatState.lastUserText = u;
        // сбрасываем маркер ИИ, чтобы новый ответ точно распознали
        chatState.lastAiText = '';
        logAdd('info', '💬 вы: ' + String(u).trim());
        try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_CHAT_USER', text: u, origin: location.origin }).catch(() => {}); } catch (e) { /* ignore */ }
      }
      // ИИ: последний видимый ответ, ждём стабилизации
      const snap = await chatSnapshot(cfg);
      if (snap.text && snap.text !== chatState.lastAiText) {
        // сдвигаем через серию стабильных тиков — не отдаём «полусырой» стрим
        chatState.pendingAi = snap.text;
        chatState.pendingStableSince = Date.now();
        chatState.lastAiText = snap.text;
      } else if (chatState.pendingAi && Date.now() - chatState.pendingStableSince > (cfg.stabilizeMs || 2200)) {
        let finalText = chatState.pendingAi;
        chatState.pendingAi = '';
        if (isGoogleSearch()) finalText = normalizeGoogleFences(finalText);
        if (/```agent/i.test(finalText)) {
          const say = extractAgentSay(finalText);
          if (say) logAdd('say', 'ИИ: ' + say);
        } else {
          logAdd('info', 'ИИ: ' + String(finalText || '').trim());
        }
        try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_CHAT_AI', text: finalText, origin: location.origin }).catch(() => {}); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
    chatTickBusy = false;
  }

  // Вставка текста от клиента в поле ввода и отправка.
  // Гарантированная отправка: клик по кнопке → если поле не очистилось, Enter
  // → повторный клик. Работает для любого текста (короткого JSON-fix и длинного
  // системного промта), независимо от того, активировал ли React кнопку сразу.
  async function injectToChat(text) {
    const cfg = await resolveConfig(null, location.origin);
    let input = null;
    if (cfg.input) { const el = document.querySelector(cfg.input); if (el && visible(el)) input = el; }
    if (!input) input = findInputHeuristic();
    if (!input) return { ok: false, error: 'поле ввода не найдено' };
    input.focus();
    setInputText(input, text);
    await sleep(400);

    const findBtn = () => {
      let b = cfg.send ? document.querySelector(cfg.send) : null;
      if (!b || !visible(b)) b = findSendHeuristic(input);
      return b;
    };

    // 1) ждём активации кнопки и кликаем
    let btn = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      btn = findBtn();
      if (btn && sendEnabled(cfg, btn)) break;
      btn = null;
      await sleep(150);
    }
    if (btn) { clickEl(btn); } else { pressEnter(input); }
    await sleep(600);

    // 2) если текст остался в поле — пробуем Enter
    if (inputHasText(input)) {
      pressEnter(input);
      await sleep(600);
    }

    // 3) всё ещё не ушло — ещё раз клик по кнопке
    if (inputHasText(input)) {
      const b2 = findBtn();
      if (b2) { clickEl(b2); await sleep(600); }
    }

    // запоминаем текст пользователя, чтобы не среагировать на собственное сообщение
    chatState.lastUserText = String(text).trim();
    chatState.lastAiText = '';
    return { ok: !inputHasText(input) };
  }

  // ----------------------------------------------- плавающая панель лога
  // Появляется только после «Включить наблюдение за чатом» (DEEP_EXT_CHAT_START).
  // Можно перетаскивать (шапка), сворачивать (—), растягивать (правый нижний угол),
  // закрыть (×). Позиция и размер сохраняются в chrome.storage.local.
  const LOG_KEY = 'logPanel';
  let logPanel = null;
  let logBody = null;
  let logStatusEl = null;
  let logHidden = false; // пользователь закрыл крестиком — не открывать заново

  function logPanelMake() {
    if (logHidden) return;
    if (logPanel) return;
    const panel = document.createElement('div');
    panel.id = 'deep-ext-log-panel';
    panel.innerHTML = '<div class="deep-ext-log-head">'
      + '<span class="deep-ext-log-title">WebAI Agent</span>'
      + '<span class="deep-ext-log-status">слушаю</span>'
      + '<button class="deep-ext-log-btn" data-act="clear" title="очистить">⌫</button>'
      + '<button class="deep-ext-log-btn" data-act="min" title="свернуть">—</button>'
      + '<button class="deep-ext-log-btn" data-act="close" title="закрыть">×</button>'
      + '</div><div class="deep-ext-log-body"></div>';
    document.documentElement.appendChild(panel);
    logPanel = panel;
    logBody = panel.querySelector('.deep-ext-log-body');
    logStatusEl = panel.querySelector('.deep-ext-log-status');

    panel.querySelector('[data-act="min"]').addEventListener('click', () => {
      panel.classList.toggle('minimized');
      saveLogPanelState();
    });
    panel.querySelector('[data-act="close"]').addEventListener('click', () => {
      hideLogPanel();
    });
    panel.querySelector('[data-act="clear"]').addEventListener('click', () => {
      logBody.innerHTML = '';
    });

    // перетаскивание за шапку
    const head = panel.querySelector('.deep-ext-log-head');
    let drag = null;
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const r0 = panel.getBoundingClientRect();
      panel.dataset.manual = '1';
      panel.style.width = r0.width + 'px';
      panel.style.height = r0.height + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      drag = { sx: e.clientX, sy: e.clientY, left: r0.left, top: r0.top };
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const x = Math.max(0, Math.min(window.innerWidth - 60, drag.left + (e.clientX - drag.sx)));
      const y = Math.max(0, Math.min(window.innerHeight - 40, drag.top + (e.clientY - drag.sy)));
      panel.style.left = x + 'px';
      panel.style.top = y + 'px';
      panel.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      saveLogPanelState();
    });

    try { if (typeof window.__deepExtRelayout === 'function') window.__deepExtRelayout(); } catch (e) { /* ignore */ }
    // восстановление позиции/размера
    try {
      chrome.storage.local.get(LOG_KEY).then((st) => {
        const s = st[LOG_KEY];
        if (!s || !logPanel) return;
        if (typeof s.left === 'number') { panel.style.left = s.left + 'px'; panel.style.right = 'auto'; panel.dataset.manual = '1'; }
        if (typeof s.top === 'number') panel.style.top = s.top + 'px';
        if (typeof s.width === 'number') panel.style.width = s.width + 'px';
        if (typeof s.height === 'number') panel.style.height = s.height + 'px';
        if (s.minimized) panel.classList.add('minimized');
      }).catch(() => {});
    } catch (e) { /* ignore */ }
  }

  function saveLogPanelState() {
    if (!logPanel) return;
    const r = logPanel.getBoundingClientRect();
    const s = {
      left: r.left, top: r.top, width: r.width, height: r.height,
      minimized: logPanel.classList.contains('minimized')
    };
    try { chrome.storage.local.set({ [LOG_KEY]: s }).catch(() => {}); } catch (e) { /* ignore */ }
  }

  function hideLogPanel() {
    logHidden = true;
    if (logPanel) { try { logPanel.remove(); } catch (e) { /* ignore */ } }
    logPanel = null; logBody = null; logStatusEl = null;
  }

  // Собираем содержимое строки лога: фрагменты команд/путей выделяем оранжевым.
  function buildLogNode(text) {
    const frag = document.createDocumentFragment();
    const s = String(text || '');
    const re = /\bexec "([^"]+)"|^(read|write|edit|append|ls) (\S+)/gm;
    let last = 0, m;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
      const span = document.createElement('span');
      span.className = 'cmd';
      span.textContent = m[1] ? ('exec "' + m[1] + '"') : (m[2] + ' ' + m[3]);
      frag.appendChild(span);
      last = m.index + m[0].length;
    }
    if (last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
    if (!frag.hasChildNodes()) frag.appendChild(document.createTextNode(s));
    return frag;
  }

  function logAdd(level, text) {
    if (!logBody) return;
    const row = document.createElement('div');
    row.className = 'deep-ext-log-row lv-' + (level || 'info');
    const ts = document.createElement('span');
    ts.className = 'ts';
    ts.textContent = new Date().toLocaleTimeString('ru-RU', { hour12: false });
    row.appendChild(ts);
    row.appendChild(buildLogNode(text));
    logBody.appendChild(row);
    while (logBody.children.length > 300) logBody.removeChild(logBody.firstChild);
    logBody.scrollTop = logBody.scrollHeight;
  }

  function logSetStatus(on) {
    if (!logStatusEl) return;
    logStatusEl.textContent = on ? 'слушаю' : 'пауза';
    logStatusEl.classList.toggle('on', !!on);
  }

  // ---------------------------------------------- панель терминала (read-only)
  // Показывает команды клиента и их вывод в реальном времени. Появляется
  // автоматически при старте наблюдения. Кнопка ⛔ убивает текущий процесс.
  let termPanel = null;
  let termBody = null;
  let termStatusEl = null;
  let termKillBtn = null;
  let termHidden = false;
  const TERM_KEY = 'termPanel';

  function termMake() {
    if (termHidden) return;
    if (termPanel) return;
    const panel = document.createElement('div');
    panel.id = 'deep-ext-term-panel';
    panel.innerHTML = '<div class="deep-ext-term-head">'
      + '<span class="deep-ext-term-title">Терминал</span>'
      + '<span class="deep-ext-term-status">простаивает</span>'
      + '<button class="deep-ext-term-btn" data-act="kill" title="убить команду" disabled>⛔</button>'
      + '<button class="deep-ext-term-btn" data-act="clear" title="очистить">⌫</button>'
      + '<button class="deep-ext-term-btn" data-act="close" title="закрыть">×</button>'
      + '</div><div class="deep-ext-term-body"></div>';
    document.documentElement.appendChild(panel);
    termPanel = panel;
    termBody = panel.querySelector('.deep-ext-term-body');
    termStatusEl = panel.querySelector('.deep-ext-term-status');
    termKillBtn = panel.querySelector('[data-act="kill"]');

    panel.querySelector('[data-act="close"]').addEventListener('click', () => { termHidden = true; panel.remove(); termPanel = null; termBody = null; });
    panel.querySelector('[data-act="clear"]').addEventListener('click', () => { if (termBody) termBody.innerHTML = ''; });
    termKillBtn.addEventListener('click', () => {
      try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_TERM_KILL' }).catch(() => {}); } catch (e) { /* ignore */ }
    });

    // перетаскивание за шапку
    const head = panel.querySelector('.deep-ext-term-head');
    let drag = null;
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      panel.dataset.manual = '1';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      drag = { sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height };
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const x = Math.max(0, Math.min(window.innerWidth - drag.w, drag.left + (e.clientX - drag.sx)));
      const y = Math.max(0, Math.min(window.innerHeight - drag.h, drag.top + (e.clientY - drag.sy)));
      panel.style.left = x + 'px'; panel.style.top = y + 'px';
      panel.style.right = 'auto'; panel.style.bottom = 'auto';
    });
    document.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      const r = panel.getBoundingClientRect();
      try { chrome.storage.local.set({ [TERM_KEY]: { left: r.left, top: r.top, width: r.width, height: r.height } }).catch(() => {}); } catch (e) { /* ignore */ }
    });

    try { if (typeof window.__deepExtRelayout === 'function') window.__deepExtRelayout(); } catch (e) { /* ignore */ }
    // восстановление позиции/размера
    try {
      chrome.storage.local.get(TERM_KEY).then((st) => {
        const s = st[TERM_KEY];
        if (!s || !panel) return;
        if (typeof s.left === 'number') { panel.style.left = s.left + 'px'; panel.style.top = s.top + 'px'; panel.style.right = 'auto'; panel.style.bottom = 'auto'; panel.dataset.manual = '1'; }
        if (typeof s.width === 'number') panel.style.width = s.width + 'px';
        if (typeof s.height === 'number') panel.style.height = s.height + 'px';
      }).catch(() => {});
    } catch (e) { /* ignore */ }
  }

  function termAdd(cls, text) {
    if (!termBody) return;
    const row = document.createElement('div');
    row.className = 'deep-ext-term-row ' + cls;
    row.textContent = String(text || '');
    termBody.appendChild(row);
    while (termBody.children.length > 500) termBody.removeChild(termBody.firstChild);
    termBody.scrollTop = termBody.scrollHeight;
  }

  function termOnCmd(cmd) {
    termMake();
    if (!termBody) return;
    termAdd('cmd', '❯ ' + cmd);
    if (termStatusEl) { termStatusEl.textContent = 'выполняется'; termStatusEl.classList.add('on'); }
    if (termKillBtn) termKillBtn.disabled = false;
  }

  function termOnOut(text) {
    if (!termBody) return;
    termAdd('out', text);
  }

  function termOnEnd(code, killed) {
    if (termStatusEl) { termStatusEl.textContent = 'простаивает'; termStatusEl.classList.remove('on'); }
    if (termKillBtn) termKillBtn.disabled = true;
    if (termBody) termAdd('end', killed ? '⛔ убито пользователем' : ('— завершено, exit=' + code));
  }

  // ----------------------------------------------------- оверлей вопроса (ask)
  // В bridge-режиме ИИ может задать вопрос через {"tool":"ask"}. Показываем
  // в чате модальное поле с вопросом и кнопками — ответ уходит на WS.
  let askOverlay = null;
  function showAskOverlay(question, askId) {
    if (askOverlay) { askOverlay.remove(); askOverlay = null; }
    const wrap = document.createElement('div');
    wrap.id = 'deep-ext-ask-overlay';
    wrap.innerHTML = '<div class="deep-ext-ask-box">'
      + '<div class="deep-ext-ask-title">ИИ спрашивает:</div>'
      + '<div class="deep-ext-ask-q"></div>'
      + '<textarea class="deep-ext-ask-input" rows="3" placeholder="ваш ответ…"></textarea>'
      + '<div class="deep-ext-ask-btns">'
      + '<button class="deep-ext-ask-cancel">Отмена</button>'
      + '<button class="deep-ext-ask-send">Отправить</button>'
      + '</div></div>';
    wrap.querySelector('.deep-ext-ask-q').textContent = String(question || '');
    document.documentElement.appendChild(wrap);
    askOverlay = wrap;
    const input = wrap.querySelector('.deep-ext-ask-input');
    setTimeout(() => input.focus(), 50);

    const close = () => { try { wrap.remove(); } catch (e) { /* ignore */ } if (askOverlay === wrap) askOverlay = null; };
    const submit = () => {
      const text = String(input.value || '').trim();
      if (!text) { input.focus(); return; }
      try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_CHAT_ANSWER', id: askId, text }).catch(() => {}); } catch (e) { /* ignore */ }
      close();
    };
    wrap.querySelector('.deep-ext-ask-send').addEventListener('click', submit);
    wrap.querySelector('.deep-ext-ask-cancel').addEventListener('click', () => {
      try { chrome.runtime.sendMessage({ type: 'DEEP_EXT_CHAT_ANSWER', id: askId, text: '', cancelled: true }).catch(() => {}); } catch (e) { /* ignore */ }
      close();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); submit(); }
      else if (e.key === 'Enter' && e.shiftKey) { /* Shift+Enter = перенос строки, не мешаем */ }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
  }

  // ---------------------------------------------------- оверлей завершения (done)
  // По центру экрана, как ask, но с одной кнопкой OK. Enter и Esc закрывают.
  let doneOverlay = null;
  const DONE_KEY = 'doneBox';
  function showDoneOverlay(summary) {
    if (doneOverlay) { doneOverlay.remove(); doneOverlay = null; }
    const wrap = document.createElement('div');
    wrap.id = 'deep-ext-done-overlay';
    wrap.innerHTML = '<div class="deep-ext-done-box">'
      + '<div class="deep-ext-done-head">✔ ЗАДАЧА ВЫПОЛНЕНА</div>'
      + '<div class="deep-ext-done-text"></div>'
      + '<div class="deep-ext-done-btns"><button class="deep-ext-done-ok">OK</button></div>'
      + '</div>';
    wrap.querySelector('.deep-ext-done-text').textContent = String(summary || 'задача завершена');
    document.documentElement.appendChild(wrap);
    doneOverlay = wrap;
    const box = wrap.querySelector('.deep-ext-done-box');
    const head = wrap.querySelector('.deep-ext-done-head');
    const okBtn = wrap.querySelector('.deep-ext-done-ok');
    setTimeout(() => okBtn.focus(), 50);

    // восстановление позиции/размера
    try {
      chrome.storage.local.get(DONE_KEY).then((st) => {
        const s = st[DONE_KEY];
        // v:1 — старое сохранение с мелкими размерами, игнорируем
        if (!s || s.v !== 3 || !box || !box.isConnected) return;
        if (typeof s.left === 'number' && typeof s.top === 'number') {
          box.style.transform = 'none';
          const w = box.offsetWidth, h = box.offsetHeight;
          const x = Math.max(0, Math.min(Math.max(0, window.innerWidth - w), s.left));
          const y = Math.max(0, Math.min(Math.max(0, window.innerHeight - h), s.top));
          box.style.left = x + 'px';
          box.style.top = y + 'px';
        }
      }).catch(() => {});
    } catch (e) { /* ignore */ }

    // перетаскивание за шапку. На mousedown сразу фиксируем текущее положение
    // через left/top (снимая translate(-50%,-50%)), иначе окно «прыгает».
    let drag = null;
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const r = box.getBoundingClientRect();
      box.style.transform = 'none';
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      drag = { sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height };
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const maxX = Math.max(0, window.innerWidth - drag.w);
      const maxY = Math.max(0, window.innerHeight - drag.h);
      const x = Math.max(0, Math.min(maxX, drag.left + (e.clientX - drag.sx)));
      const y = Math.max(0, Math.min(maxY, drag.top + (e.clientY - drag.sy)));
      box.style.left = x + 'px';
      box.style.top = y + 'px';
    });
    document.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      saveDoneState();
    });

    function saveDoneState() {
      if (!box || !box.isConnected) return;
      const r = box.getBoundingClientRect();
      try { chrome.storage.local.set({ [DONE_KEY]: { v: 3, left: r.left, top: r.top } }).catch(() => {}); } catch (e) { /* ignore */ }
    }

    const close = () => {
      saveDoneState();
      try { wrap.remove(); } catch (e) { /* ignore */ }
      if (doneOverlay === wrap) doneOverlay = null;
      document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (e) => {
      if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    };
    okBtn.addEventListener('click', close);
    document.addEventListener('keydown', onKey, true);
  }

  // ------------------------------------------------------------------- приём
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case 'DEEP_EXT_PING':
        sendResponse({ ok: true, origin: location.origin });
        break;
      case 'DEEP_EXT_RUN_TASK': {
        runTask(msg).then(sendResponse);
        return true; // async sendResponse
      }
      case 'DEEP_EXT_CANCEL': {
        CANCELLED.add(msg.id);
        const it = interruptGeneration();
        sendResponse({ ok: true, interrupted: it.clicked, reason: it.reason || '' });
        break;
      }
      case 'DEEP_EXT_PICK':
        startPicker();
        sendResponse({ ok: true });
        break;
      case 'DEEP_EXT_CHAT_START':
        startChatWatch();
        sendResponse({ ok: true, origin: location.origin });
        break;
      case 'DEEP_EXT_CHAT_STOP':
        stopChatWatch();
        sendResponse({ ok: true });
        break;
      case 'DEEP_EXT_DISABLE': {
        // глобальный выключатель: прекращаем наблюдение, убираем все оверлеи
        stopChatWatch();
        try { if (askOverlay) { askOverlay.remove(); askOverlay = null; } } catch (e) { /* ignore */ }
        try { if (doneOverlay) { doneOverlay.remove(); doneOverlay = null; } } catch (e) { /* ignore */ }
        try { hideLogPanel(); } catch (e) { /* ignore */ }
        try { if (termPanel) { termPanel.remove(); termPanel = null; termBody = null; } } catch (e) { /* ignore */ }
        try { if (typeof window.__deepExtShiftOff === 'function') window.__deepExtShiftOff(); } catch (e) { /* ignore */ }
        try { removeJsonFixButton(); } catch (e) { /* ignore */ }
        logHidden = true;
        termHidden = true;
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_CHAT_INJECT': {
        injectToChat(String(msg.text || '')).then(sendResponse);
        return true;
      }
      case 'DEEP_EXT_CHAT_ASK': {
        showAskOverlay(String(msg.text || ''), msg.id);
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_CHAT_ASK_CLOSE': {
        if (askOverlay) { askOverlay.remove(); askOverlay = null; }
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_TERM_CMD': {
        termOnCmd(msg.cmd);
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_TERM_OUT': {
        termOnOut(msg.text);
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_TERM_END': {
        termOnEnd(msg.code, msg.killed);
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_CHAT_LOG': {
        if (!logPanel) logPanelMake();
        logAdd(msg.level || 'info', msg.text || '');
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_WS_DOWN': {
        if (!logPanel) logPanelMake();
        logAdd('err', '⚠ связь с клиентом потеряна — если ждёте ответ ИИ, отправьте запрос заново после восстановления');
        toast('⚠ Связь с клиентом потеряна. Если ждёте ответ — отправьте запрос заново после восстановления.', true);
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_WS_UP': {
        if (!logPanel) logPanelMake();
        logAdd('ok', '✔ связь с клиентом восстановлена');
        toast('✔ Связь с клиентом восстановлена.', false);
        sendResponse({ ok: true });
        break;
      }
      case 'DEEP_EXT_CHAT_DONE': {
        showDoneOverlay(String(msg.text || ''));
        sendResponse({ ok: true });
        break;
      }
    }
  });
})();

// Автозапуск наблюдения: если клиент в bridge-режиме, он попросит старт через
// background; но и при простом открытии вкладки ИИ включаем наблюдение, чтобы
// не пропустить первое сообщение. Реагируем только на известные ИИ-хосты.
(() => {
  // проект работает с chat.deepseek.com, ChatGPT (chatgpt.com / chat.openai.com)
  // и Google AI Mode (www.google.com/search)
  try {
    const host = location.hostname.replace(/^www\./, '');
    const isDeep = host === 'chat.deepseek.com';
    const isChatGPT = host === 'chatgpt.com' || host === 'chat.openai.com';
    const isGoogle = host === 'google.com' && location.pathname.startsWith('/search');
    if (!isDeep && !isChatGPT && !isGoogle) return;
    // наблюдение возобновляем только если пользователь его включал
    chrome.storage.local.get(['watchState', 'extEnabled']).then((st) => {
      if (!st || st.extEnabled === false) return;
      if (!st.watchState) return;
      setTimeout(() => {
        try {
          const fn = window.__deepExtStartWatch;
          if (typeof fn === 'function') fn();
        } catch (e) { /* ignore */ }
      }, 1500);
    }).catch(() => {});
  } catch (e) { /* ignore */ }
})();

// ---- DeepSeek: сдвиг чата влево + раскладка панелей ----
// 1. Применяем padding к ds-virtual-list-items (left=0, right=ширина-контента).
// 2. По реальной геометрии контента выставляем left/right/top/bottom
//    для панелей лога и терминала, чтобы они всегда стояли справа
//    независимо от размера окна.
(() => {
  try {
    if (location.hostname.replace(/^www\./, '') !== 'chat.deepseek.com') return;
  } catch (e) { return; }

  const FULL = 'calc((100% - var(--message-list-max-width)))';
  const layoutCache = { w: 0, h: 0, contentRight: null };
  // Сдвиг по умолчанию ВЫКЛЮЧЕН: при загрузке страницы стандартный CSS
  // DeepSeek не трогаем. Включается на старте наблюдения, откатывается при
  // выключении наблюдения или самого расширения.
  let shiftActive = false;
  // Запоминаем исходные inline-значения, чтобы вернуть их при откате.
  const savedStyles = new WeakMap();

  // Сдвиг реализован CSS-классом на <html>. JS только включает/выключает
  // класс и снимает возможные inline-остатки от старых версий расширения —
  // тогда и старые, и пересозданные React-узлы одинаково возвращаются к
  // родным стилям DeepSeek.
  function applyShift() {
    if (!shiftActive) return;
    // Только класс на <html>. Родные inline-стили DeepSeek (padding-left/right
    // с calc(...)) НЕ трогаем: наш CSS с !important их всё равно перебивает,
    // а при выключении они снова заработают сами — без ручного восстановления.
    document.documentElement.classList.add('deep-ext-shift-active');
  }

  function revertShift() {
    shiftActive = false;
    // Снимаем класс — браузер сам возвращает родные inline-стили DeepSeek
    // (padding-left/right: calc(.../2)), которые мы никогда не удаляли.
    document.documentElement.classList.remove('deep-ext-shift-active');
  }

  try {
    window.__deepExtShiftOn = () => {
      shiftActive = true;
      applyShift();
      // геометрия изменилась (чат сдвинулся) — замер правого края надо повторить
      layoutCache.contentRight = null;
      layoutPanels();
    };
    window.__deepExtShiftOff = () => {
      revertShift();
      // чат вернулся по центру — старый замер больше не актуален
      layoutCache.contentRight = null;
    };
  } catch (e) { /* ignore */ }

  // Позиционируем панели от фактического правого края контента DeepSeek.
  // Однократный замер правого края контента DeepSeek. Берём тот .ds-virtual-list-items,
  // у которого есть paddingRight (то есть применён --message-list-max-width);
  // игнорируем внешнюю обёртку без такого padding. Значение ФИКСИРУЕТСЯ и не
  // пересчитывается при скролле — это и было причиной «сжатия» панелей.
  function measureContentRight() {
    // Приоритет: контейнер .aaff8b8f (текущая разметка DeepSeek — правая
    // граница composer/области ввода). Именно от него просил считать отступ.
    // Хеш может меняться при релизах DeepSeek — тогда сработает fallback.
    const aaff = document.querySelector('[class*="aaff8b8f"]');
    if (aaff) {
      const r = aaff.getBoundingClientRect();
      const cr = r.right;
      if (cr > 300 && cr < window.innerWidth - 100) return cr;
    }
    // Fallback: .ds-virtual-list-items с paddingRight от --message-list-max-width
    const cands = document.querySelectorAll('.ds-virtual-list-items, [class*="ds-virtual-list-items"]');
    let best = null;
    for (const vl of cands) {
      const cs = getComputedStyle(vl);
      const pr = parseFloat(cs.paddingRight) || 0;
      if (pr <= 0) continue;
      const r = vl.getBoundingClientRect();
      const cr = r.right - pr;
      if (cr < 300 || cr > window.innerWidth - 100) continue;
      if (best === null || cr > best) best = cr;
    }
    return best;
  }

  function layoutPanels() {
    const log = document.getElementById('deep-ext-log-panel');
    const term = document.getElementById('deep-ext-term-panel');
    if (!log && !term) return;
    if (layoutCache.contentRight === null) {
      const measured = measureContentRight();
      if (measured === null) return; // VL ещё не отрисован — повторим позже
      layoutCache.contentRight = measured;
    }
    const contentRight = layoutCache.contentRight;

    const marginV = 8;
    const gapV = 14;
    // Симметричные отступы: ширина окон ограничена maxW, а остаток
    // свободного пространства делится поровну — одинаковый отступ от
    // поля ввода (contentRight) и от правого края окна браузера.
    const availW = window.innerWidth - contentRight;
    const minGap = 16;
    const maxW = 780;
    // Слева — 14px, как зазор между самими окнами (gapV).
    // Справа — двойной симметричный отступ от прошлой версии.
    const leftGap = gapV;
    // опорное значение — прежний симметричный отступ (что видел пользователь)
    let refWidth = Math.min(maxW, availW - minGap * 2);
    if (refWidth < 260) refWidth = Math.max(260, Math.min(maxW, availW - 16));
    const refSide = Math.max(minGap, Math.round((availW - refWidth) / 2));
    const rightGap = refSide * 2 + 3;
    let panelWidth = Math.max(260, Math.min(maxW, availW - leftGap - rightGap));
    const leftPos = contentRight + leftGap;
    const availH = window.innerHeight - marginV * 2 - gapV;
    const logH = Math.round(availH * 0.56);
    const termH = availH - logH;

    if (log && log.dataset.manual !== '1') {
      log.style.left = leftPos + 'px';
      log.style.right = 'auto';
      log.style.top = marginV + 'px';
      log.style.bottom = 'auto';
      log.style.width = panelWidth + 'px';
      log.style.height = logH + 'px';
    }
    if (term && term.dataset.manual !== '1') {
      term.style.left = leftPos + 'px';
      term.style.right = 'auto';
      term.style.top = (marginV + logH + gapV) + 'px';
      term.style.bottom = 'auto';
      term.style.width = panelWidth + 'px';
      term.style.height = termH + 'px';
    }
  }

  function tick() { applyShift(); layoutPanels(); }
  // При мутациях (в т.ч. скролле) двигаем только padding чата — панели
  // НЕ трогаем, чтобы ширина/позиция не «прыгали» при прокрутке ленты.
  function tickShiftOnly() { applyShift(); }

  tick();
  setTimeout(tick, 300);
  setTimeout(tick, 1000);
  setTimeout(tick, 2500);
  let last = 0;
  try {
    new MutationObserver(() => {
      const now = Date.now();
      if (now - last < 1500) return;
      last = now;
      tickShiftOnly();
    }).observe(document.body, { childList: true, subtree: true });
  } catch (e) { /* ignore */ }
  window.addEventListener('resize', () => {
    layoutCache.contentRight = null;
    // при ресайзе окна возвращаем автораскладку обеим панелям,
    // как было задумано для окна лога
    try { const l = document.getElementById('deep-ext-log-panel'); if (l) delete l.dataset.manual; } catch (e) { /* ignore */ }
    try { const t = document.getElementById('deep-ext-term-panel'); if (t) delete t.dataset.manual; } catch (e) { /* ignore */ }
    tick();
  });
  // публикуем relayout наружу — панели создаются позже, при старте наблюдения
  try { window.__deepExtRelayout = tick; } catch (e) { /* ignore */ }
  // повторяем замер, пока VL не появится и пока панели не будут созданы
  const layoutRetry = setInterval(() => {
    const hasPanels = !!(document.getElementById('deep-ext-log-panel') || document.getElementById('deep-ext-term-panel'));
    if (layoutCache.contentRight !== null && hasPanels) { clearInterval(layoutRetry); return; }
    tick();
  }, 500);
  setTimeout(() => clearInterval(layoutRetry), 60000);
})();
