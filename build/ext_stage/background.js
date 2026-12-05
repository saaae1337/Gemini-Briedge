// WebAI Agent Bridge — background service worker.
// Держит WebSocket-соединение с локальным клиентом (webai-agent),
// принимает задачи, направляет их в контент-скрипт нужного таба,
// пересылает прогресс и возвращает результат.

const DEFAULT_URL = 'ws://127.0.0.1:8765';
const EXT_VERSION = '1.2.0';

let ws = null;
let wsUrl = DEFAULT_URL;
let connected = false;
let wasDisconnected = false; // true = связь была и оборвалась, ещё не восстановлена
let reconnectTimer = null;
let heartbeatTimer = null;
let awaitingPong = false;
let extHelloed = false;
let swKeepAliveTimer = null;

// --------------------------------------------------------------- websocket

async function loadUrl() {
  try {
    const st = await chrome.storage.local.get(['serverUrl', 'servers', 'activeKey']);
    // миграция старого одиночного адреса в список серверов
    if ((!st.servers || !st.servers.length) && st.serverUrl) {
      const m = /^wss?:\/\/([^:\/]+):(\d+)/.exec(st.serverUrl);
      if (m) {
        const s = { name: m[1] + ':' + m[2], host: m[1], port: parseInt(m[2], 10) };
        await chrome.storage.local.set({ servers: [s], activeKey: m[1] + ':' + m[2] });
        wsUrl = 'ws://' + m[1] + ':' + m[2];
        return;
      }
    }
    if (st.activeKey) wsUrl = 'ws://' + st.activeKey;
  } catch (e) { /* ignore */ }
}

async function saveUrl(url) {
  wsUrl = url;
  try { await chrome.storage.local.set({ serverUrl: url }); } catch (e) { /* ignore */ }
  reconnectNow();
}

function setBadge(on) {
  try {
    chrome.action.setBadgeText({ text: on ? 'ok' : 'x' });
    chrome.action.setBadgeBackgroundColor({ color: on ? '#10b981' : '#94a3b8' });
  } catch (e) { /* ignore */ }
}

function notifyPopup() {
  try {
    chrome.runtime.sendMessage({ type: 'DEEP_EXT_STATUS', connected, url: wsUrl }).catch(() => {});
  } catch (e) { /* ignore */ }
}

function connect() {
  if (!extEnabled) return;
  clearTimeout(reconnectTimer);
  clearInterval(heartbeatTimer);
  try { if (ws) { ws.onclose = null; ws.close(); } } catch (e) { /* ignore */ }
  ws = null;
  connected = false;
  setBadge(false);
  notifyPopup();

  let sock;
  try {
    sock = new WebSocket(wsUrl);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  ws = sock;

  sock.onopen = () => {
    connected = true;
    if (wasDisconnected) { wasDisconnected = false; broadcastWsState('DEEP_EXT_WS_UP'); }
    awaitingPong = false;
    extHelloed = false;
    setBadge(true);
    notifyPopup();
    send({ type: 'ext-hello', version: EXT_VERSION });
    heartbeatTimer = setInterval(heartbeat, 20000); // 20с: клиент отвечает асинхронно, но даём запас на долгие команды
    // bridge: восстанавливаем наблюдение только если оно было включено пользователем
    if (watchState) ensureChatWatch().catch(() => {});
    // держим MV3 service worker активным, чтобы WS не рвался по idle-таймеру
    try {
      if (swKeepAliveTimer) clearInterval(swKeepAliveTimer);
      swKeepAliveTimer = setInterval(() => {
        try { chrome.runtime.getPlatformInfo(() => {}); } catch (e) { /* ignore */ }
      }, 20000);
    } catch (e) { /* ignore */ }
  };

  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    handleMessage(msg);
  };

  sock.onclose = (ev) => {
    if (connected) { wasDisconnected = true; broadcastWsState('DEEP_EXT_WS_DOWN'); }
    connected = false;
    clearInterval(heartbeatTimer);
    setBadge(false);
    notifyPopup();
    console.warn('[deep-ext] WS закрыт: code=' + (ev && ev.code) + ' reason=' + (ev && ev.reason));
    scheduleReconnect();
  };

  sock.onerror = () => {
    try { sock.close(); } catch (e) { /* ignore */ }
  };
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ }
  }
}

function heartbeat() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (awaitingPong) {
    console.warn('[deep-ext] pong не пришёл за 20с — закрываю соединение');
    try { ws.close(); } catch (e) { /* ignore */ }
    return;
  }
  awaitingPong = true;
  send({ type: 'ping' });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 2000);
}

// Рассылаем во все вкладки ИИ событие о потере/восстановлении связи,
// чтобы content показал пользователю предупреждение в панели лога.
// Рассылка только в известную вкладку DeepSeek (или в единственную открытую).
function broadcastWsState(type) {
  (async () => {
    let tab = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : null;
    if (!tab) tab = await findChatTab();
    if (!tab) return;
    try { await chrome.tabs.sendMessage(tab.id, { type }); } catch (e) { /* ignore */ }
  })().catch(() => {});
}

function reconnectNow() {
  clearTimeout(reconnectTimer);
  connect();
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'pong':
      awaitingPong = false;
      console.log('[deep-ext] pong ok');
      break;
    case 'ping':
      send({ type: 'pong' });
      break;
    case 'task':
      handleTask(msg);
      break;
    case 'cancel':
      handleCancel(msg);
      break;
    case 'echo-test':
      send({ type: 'echo-test-result', id: msg.id, ok: true, text: 'связь клиент ↔ расширение установлена' });
      break;
    case 'echo-test-result':
      try {
        chrome.runtime.sendMessage({
          type: 'echo-test-result', id: msg.id,
          ok: msg.ok, text: msg.text, error: msg.error
        }).catch(() => {});
      } catch (e) { /* popup закрыт */ }
      break;
    case 'chat-inject':
      // клиент просит напечатать сообщение в чат (результаты, системный промт)
      injectIntoChat(msg.text, msg.site).then((r) => {
        if (msg.id) { try { chrome.runtime.sendMessage({ type: 'INJECT_RESULT', id: msg.id, ok: !!(r && r.ok), error: (r && r.error) || '' }).catch(() => {}); } catch (e) { /* ignore */ } }
      });
      break;
    case 'term-cmd':
      sendToChat({ type: 'DEEP_EXT_TERM_CMD', cmd: msg.cmd });
      break;
    case 'term-out':
      sendToChat({ type: 'DEEP_EXT_TERM_OUT', text: msg.text });
      break;
    case 'term-end':
      sendToChat({ type: 'DEEP_EXT_TERM_END', code: msg.code, killed: msg.killed });
      break;
    case 'chat-log': {
      // лог от клиента → только в панель DeepSeek-вкладки
      (async () => {
        let t = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : null;
        if (!t) t = await findChatTab();
        if (!t) return;
        try { await chrome.tabs.sendMessage(t.id, { type: 'DEEP_EXT_CHAT_LOG', level: msg.level, text: msg.text }); } catch (e) { /* ignore */ }
      })().catch(() => {});
      break;
    }
    case 'chat-ask':
      showAskInChat(msg.text, msg.id);
      break;
    case 'chat-ask-close':
      closeAskInChat(msg.id);
      break;
    case 'chat-done':
      showDoneInChat(msg.text);
      break;
    case 'hello':
      send({ type: 'ext-hello', version: EXT_VERSION });
      break;
  }
}

// ------------------------------------------------------------------- задачи

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function originPattern(origin) {
  try {
    const u = new URL(origin);
    return u.origin + '/*';
  } catch (e) {
    return origin + '/*';
  }
}

// Хосты с готовыми пресетами селекторов (дублируют PRESETS content-скрипта)
// Проект работает с chat.deepseek.com, ChatGPT (chatgpt.com / chat.openai.com)
// и Google AI Mode (www.google.com/search).
const DEEPSEEK_HOST = 'chat.deepseek.com';
const CHATGPT_HOSTS = ['chatgpt.com', 'chat.openai.com'];

// Является ли URL страницей поддерживаемого веб-ИИ.
// Google — только страница поиска/ИИ-режима /search.
function isAiUrl(u) {
  if (!u) return false;
  const host = u.hostname.replace(/^www\./, '');
  if (host === DEEPSEEK_HOST) return true;
  if (CHATGPT_HOSTS.includes(host)) return true;
  if (host === 'google.com' && u.pathname.startsWith('/search')) return true;
  return false;
}

// Открытая вкладка настроенного ИИ (DeepSeek или Google AI Mode).
async function findOpenAiTab(_preferOrigin) {
  let tabs;
  try { tabs = await chrome.tabs.query({}); } catch (e) { return null; }
  const cands = [];
  for (const t of tabs) {
    if (t.discarded) continue;
    let u;
    try { u = new URL(t.url || ''); } catch (e) { continue; }
    if (!isAiUrl(u)) continue;
    cands.push({ tab: t, origin: u.origin, score: 1 });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => (b.tab.lastAccessed || 0) - (a.tab.lastAccessed || 0));
  return cands[0];
}

async function waitForTabComplete(tabId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete') return true;
    } catch (e) { return false; }
    await sleep(250);
  }
  return false;
}

async function ensureInjected(tabId) {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'DEEP_EXT_PING' });
    if (resp && resp.ok) return true;
  } catch (e) { /* не отвечает — инжектим */ }
  try {
    // content.css нужен только для оверлея выбора полей; ошибки не критичны
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    } catch (cssErr) { /* например, chrome:// — пропускаем */ }
    // в executeScript допустимы только .js — content.css там ломал всю инъекцию
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });
    await sleep(300);
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'DEEP_EXT_PING' });
    return !!(resp && resp.ok);
  } catch (e) {
    console.error('[deep-ext] inject failed', e);
    return false;
  }
}

async function ensureTab(origin, makeActive) {
  const pattern = originPattern(origin);
  let tabs = await chrome.tabs.query({ url: pattern });
  tabs = tabs.filter((t) => !t.discarded);
  let tab;
  if (tabs.length) {
    tab = tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
    if (tab.status === 'loading') await waitForTabComplete(tab.id, 30000);
    if (makeActive) { try { await chrome.tabs.update(tab.id, { active: true }); } catch (e) { /* ignore */ } }
  } else {
    tab = await chrome.tabs.create({ url: origin, active: !!makeActive });
    await waitForTabComplete(tab.id, 30000);
    await sleep(1200);
  }
  const ok = await ensureInjected(tab.id);
  if (!ok) throw new Error('не удалось внедрить скрипт в страницу (страница готова? ' + origin + ')');
  return tab.id;
}

async function handleTask(task) {
  let origin = task.site || 'https://chat.deepseek.com';
  let tabId;
  try {
    if (task.newTab === true) {
      // явно попросили новый чат — как раньше: вкладка настроенного сайта
      tabId = await ensureTab(origin, true);
    } else {
      // сначала ищем УЖЕ ОТКРЫТУЮ вкладку настроенного ИИ: сайт с сохранёнными
      // полями («Настроить поля» в popup) или совпадающий с сайтом из клиента.
      // Так задача уходит в qwen/claude/что открыто, а не в дефолтный deepseek.
      const open = await findOpenAiTab(origin);
      if (open) {
        origin = open.origin;
        tabId = open.tab.id;
        if (open.tab.status === 'loading') await waitForTabComplete(tabId, 30000);
        const ok = await ensureInjected(tabId);
        if (!ok) throw new Error('не удалось внедрить скрипт в открытую вкладку ' + origin);
      } else {
        tabId = await ensureTab(origin, false);
      }
    }
  } catch (e) {
    send({ type: 'task-result', id: task.id, ok: false, error: String(e.message || e) });
    return;
  }
  // Пока задача ждёт ответ страницы, не даём MV3-сервис-воркеру уснуть:
  // уснувший воркер теряет обещание ниже, task-result никогда не уходит
  // клиенту и шаг «висит». Вызов любого chrome.* API сбрасывает idle-таймер.
  const swKeepAlive = setInterval(() => {
    try { chrome.runtime.getPlatformInfo(() => {}); } catch (e) { /* ignore */ }
  }, 20000);
  try {
    // конфиг сайта подтягиваем из storage прямо здесь (content тоже умеет, но так надёжнее)
    const result = await new Promise((resolve) => {
      let settled = false;
      chrome.tabs.sendMessage(
        tabId,
        { type: 'DEEP_EXT_RUN_TASK', id: task.id, prompt: task.prompt, origin, config: task.config, maxWaitMs: task.maxWaitMs },
        (resp) => {
          settled = true;
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message });
          else resolve(resp || { ok: false, error: 'пустой ответ от страницы' });
        }
      );
      // страховка от зависания канала
      setTimeout(() => {
        if (!settled) resolve({ ok: false, error: 'страница не ответила вовремя (канал закрыт — сервис-воркер уснул?)' });
      }, (task.maxWaitMs || 300000) + 30000);
    });
    send({ type: 'task-result', id: task.id, ok: !!result.ok, text: result.text, error: result.error, warning: result.warning });
  } catch (e) {
    send({ type: 'task-result', id: task.id, ok: false, error: String(e.message || e) });
  } finally {
    clearInterval(swKeepAlive);
  }
}

// ---------------------------------------------------- чат-режим (bridge)
// Клиент не спрашивает «какой таб», а просто слушает наблюдения content-скрипта.
// Мы шлём chat-state (есть ли активный таб), chat-user и chat-ai в WS.
let chatTabId = null;
let watchState = false;
let extEnabled = true;

try {
  chrome.storage.local.get(['watchState', 'extEnabled']).then((st) => {
    watchState = !!st.watchState;
    extEnabled = st.extEnabled !== false;
  }).catch(() => {});
} catch (e) { /* ignore */ }

async function setEnabled(on) {
  extEnabled = !!on;
  try { await chrome.storage.local.set({ extEnabled: extEnabled }); } catch (e) { /* ignore */ }
  if (!extEnabled) {
    // полная остановка: наблюдение, WS, всё
    try { await stopChatWatch(); } catch (e) { /* ignore */ }
    watchState = false;
    try { await chrome.storage.local.set({ watchState: false }); } catch (e) { /* ignore */ }
    try { if (ws) { ws.onclose = null; ws.close(); } } catch (e) { /* ignore */ }
    ws = null; connected = false;
    setBadge(false);
    try { chrome.action.setBadgeText({ text: 'off' }); } catch (e) { /* ignore */ }
    try { chrome.action.setBadgeBackgroundColor({ color: '#4b5563' }); } catch (e) { /* ignore */ }
    // убираем оверлеи и панель лога в DeepSeek-вкладке
    try {
      const t = await findChatTab();
      if (t) await chrome.tabs.sendMessage(t.id, { type: 'DEEP_EXT_DISABLE' }).catch(() => {});
    } catch (e) { /* ignore */ }
  } else {
    setBadge(false);
    loadUrl().then(connect);
    if (watchState) ensureChatWatch().catch(() => {});
  }
  try { chrome.runtime.sendMessage({ type: 'ENABLED_CHANGED', on: extEnabled }).catch(() => {}); } catch (e) { /* ignore */ }
  notifyPopup();
}

async function stopChatWatch() {
  watchState = false;
  try { await chrome.storage.local.set({ watchState: false }); } catch (e) { /* ignore */ }
  const tabs = chatTabId ? [{ id: chatTabId }] : [];
  if (!tabs.length) {
    try {
      const t = await findChatTab();
      if (t) tabs.push({ id: t.id });
    } catch (e) { /* ignore */ }
  }
  for (const t of tabs) {
    try { await chrome.tabs.sendMessage(t.id, { type: 'DEEP_EXT_CHAT_STOP' }); } catch (e) { /* ignore */ }
  }
}

async function sendToChat(msg) {
  let tab = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : null;
  if (!tab) tab = await findChatTab();
  if (!tab) return;
  // content-скрипт может быть не готов (SW проснулся, вкладка перезагрузилась,
  // content ещё не поднялся) — сначала пингуем/внедряем, затем шлём.
  try {
    const ok = await ensureInjected(tab.id);
    if (!ok) {
      // одна повторная попытка — иногда content поднимается на 200–500 мс позже
      await new Promise((r) => setTimeout(r, 400));
      const ok2 = await ensureInjected(tab.id);
      if (!ok2) return;
    }
    await chrome.tabs.sendMessage(tab.id, msg);
  } catch (e) {
    // вторая попытка: возможно, вкладка перезагрузилась и id сменился
    try {
      const t2 = await findChatTab();
      if (!t2) return;
      chatTabId = t2.id;
      await ensureInjected(t2.id);
      await chrome.tabs.sendMessage(t2.id, msg);
    } catch (e2) { /* ignore */ }
  }
}

// Ищем вкладку ИИ. Если задан site (URL активной вкладки) — приоритет
// отдаём вкладке того же хоста, иначе — первой подходящей.
async function findChatTab(site) {
  let siteHost = '';
  try { if (site) siteHost = new URL(site).hostname.replace(/^www\./, ''); } catch (e) { /* ignore */ }
  try {
    const tabs = await chrome.tabs.query({});
    let first = null;
    for (const t of tabs) {
      if (t.discarded) continue;
      let u; try { u = new URL(t.url || ''); } catch (e) { continue; }
      if (!isAiUrl(u)) continue;
      const h = u.hostname.replace(/^www\./, '');
      if (siteHost && h === siteHost) return t;
      if (!first) first = t;
    }
    return first;
  } catch (e) { /* ignore */ }
  return null;
}

async function injectIntoChat(text, site) {
  if (!text) return { ok: false, error: 'пустой текст' };
  let siteHost = '';
  try { if (site) siteHost = new URL(site).hostname.replace(/^www\./, ''); } catch (e) { /* ignore */ }
  let tab = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : null;
  // если сохранённая вкладка не того хоста, что запрошен, — перерешаем
  if (tab && siteHost) {
    let th = '';
    try { th = new URL(tab.url || '').hostname.replace(/^www\./, ''); } catch (e) { /* ignore */ }
    if (th !== siteHost) tab = null;
  }
  if (!tab) tab = await findChatTab(site);
  if (!tab) {
    send({ type: 'chat-log', level: 'error', text: 'нет открытой вкладки ИИ для вставки сообщения' });
    return { ok: false, error: 'нет открытой вкладки ИИ (DeepSeek/ChatGPT/Google)' };
  }
  chatTabId = tab.id;
  await ensureInjected(tab.id);
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_CHAT_INJECT', text });
    try { await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_CHAT_LOG', level: 'ok', text: '→ отправлено в чат (' + text.length + ' симв.)' }); } catch (e) { /* ignore */ }
    return { ok: true };
  } catch (e) {
    send({ type: 'chat-log', level: 'error', text: 'не удалось вставить в чат: ' + e.message });
    return { ok: false, error: 'не удалось вставить в чат: ' + e.message };
  }
}

async function ensureChatWatch() {
  const tab = await findChatTab();
  if (!tab) return;
  chatTabId = tab.id;
  watchState = true;
  try { await chrome.storage.local.set({ watchState: true }); } catch (e) { /* ignore */ }
  await ensureInjected(tab.id);
  try { await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_CHAT_START' }); } catch (e) { /* ignore */ }
}

async function showAskInChat(text, id) {
  const tab = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : await findChatTab();
  if (!tab) { send({ type: 'chat-answer', id, text: '', error: 'нет открытой вкладки ИИ' }); return; }
  chatTabId = tab.id;
  await ensureInjected(tab.id);
  try { await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_CHAT_ASK', text, id }); } catch (e) { /* ignore */ }
}

async function showDoneInChat(text) {
  const tab = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : await findChatTab();
  if (!tab) return;
  chatTabId = tab.id;
  await ensureInjected(tab.id);
  try { await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_CHAT_DONE', text }); } catch (e) { /* ignore */ }
}

async function closeAskInChat(id) {
  const tab = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : null;
  if (!tab) return;
  try { await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_CHAT_ASK_CLOSE', id }); } catch (e) { /* ignore */ }
}

async function handleCancel(msg) {
  // Отмена задачи = прервать генерацию на сайте: только в DeepSeek-вкладке.
  let tab = chatTabId ? await chrome.tabs.get(chatTabId).catch(() => null) : null;
  if (!tab) tab = await findChatTab();
  if (!tab) return;
  try { await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_CANCEL', id: msg.id }); } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------------- popup

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;
  switch (msg.type) {
    case 'GET_STATUS':
      sendResponse({ connected, url: wsUrl, version: EXT_VERSION });
      break;
    case 'SET_URL':
      saveUrl(msg.url).then(() => sendResponse({ ok: true }));
      return true;
    case 'GET_SERVERS':
      (async () => {
        try {
          const st = await chrome.storage.local.get(['servers', 'activeKey']);
          sendResponse({ servers: st.servers || [], activeKey: st.activeKey || '' });
        } catch (e) { sendResponse({ servers: [], activeKey: '' }); }
      })();
      return true;
    case 'ADD_SERVER':
      (async () => {
        try {
          const s = msg.server;
          if (!s || !s.host || !s.port) { sendResponse({ ok: false, error: 'некорректный сервер' }); return; }
          const st = await chrome.storage.local.get(['servers']);
          const list = st.servers || [];
          const key = s.host + ':' + s.port;
          // заменяем, если такой уже есть (по host:port), иначе добавляем
          const idx = list.findIndex((x) => (x.host + ':' + x.port) === key);
          if (idx >= 0) list[idx] = s; else list.push(s);
          // keepActive=true — при редактировании неактивного сервера соединение
          // не переключаем и активный ключ не меняем.
          if (msg.keepActive) {
            const stA = await chrome.storage.local.get(['activeKey']);
            await chrome.storage.local.set({ servers: list });
            if (stA.activeKey) { wsUrl = 'ws://' + stA.activeKey; }
            sendResponse({ ok: true });
            return;
          }
          await chrome.storage.local.set({ servers: list, activeKey: key, serverUrl: 'ws://' + key });
          wsUrl = 'ws://' + key;
          connect();
          sendResponse({ ok: true });
        } catch (e) { sendResponse({ ok: false, error: String(e) }); }
      })();
      return true;
    case 'DEL_SERVER':
      (async () => {
        try {
          const st = await chrome.storage.local.get(['servers', 'activeKey']);
          let list = (st.servers || []).filter((x) => (x.host + ':' + x.port) !== msg.key);
          let activeKey = st.activeKey;
          if (activeKey === msg.key) {
            if (list.length) {
              activeKey = list[0].host + ':' + list[0].port;
              wsUrl = 'ws://' + activeKey;
            } else {
              activeKey = '';
            }
          }
          await chrome.storage.local.set({ servers: list, activeKey, serverUrl: activeKey ? 'ws://' + activeKey : '' });
          connect();
          sendResponse({ ok: true });
        } catch (e) { sendResponse({ ok: false, error: String(e) }); }
      })();
      return true;
    case 'SET_SERVER':
      (async () => {
        try {
          const s = msg.server;
          if (!s || !s.host || !s.port) { sendResponse({ ok: false, error: 'некорректный сервер' }); return; }
          const key = s.host + ':' + s.port;
          await chrome.storage.local.set({ activeKey: key, serverUrl: 'ws://' + key });
          wsUrl = 'ws://' + key;
          connect();
          sendResponse({ ok: true });
        } catch (e) { sendResponse({ ok: false, error: String(e) }); }
      })();
      return true;
    case 'START_PICK':
      (async () => {
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('нет активной вкладки');
          await ensureInjected(tab.id);
          await chrome.tabs.sendMessage(tab.id, { type: 'DEEP_EXT_PICK' });
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: String(e.message || e) });
        }
      })();
      return true;
    case 'GET_SITE':
      (async () => {
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          const origin = tab ? new URL(tab.url).origin : null;
          let saved = null;
          if (origin) {
            const st = await chrome.storage.local.get('site:' + origin);
            saved = st['site:' + origin] || null;
          }
          sendResponse({ origin, saved, connected, url: wsUrl });
        } catch (e) {
          sendResponse({ error: String(e.message || e) });
        }
      })();
      return true;
    case 'RESET_SITE':
      (async () => {
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          const origin = tab ? new URL(tab.url).origin : null;
          if (origin) await chrome.storage.local.remove('site:' + origin);
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: String(e.message || e) });
        }
      })();
      return true;
    case 'ECHO_TEST':
      send({ type: 'echo-test', id: 'popup-' + Date.now() });
      // ответ придёт как echo-test-result и будет разослан popup'у
      sendResponse({ ok: true });
      break;
    case 'DEEP_EXT_CHAT_STATE':
      send({ type: 'chat-state', origin: msg.origin });
      break;
    case 'DEEP_EXT_WATCH_STARTED':
      watchState = true;
      try { chrome.storage.local.set({ watchState: true }).catch(() => {}); } catch (e) { /* ignore */ }
      // статус не рассылаем: у этого события нет данных о связи, popup показал бы
      // «нет связи» (connected=undefined). Связь обновляется через GET_STATUS.
      break;
    case 'DEEP_EXT_CHAT_USER':
      send({ type: 'chat-user', text: msg.text, origin: msg.origin });
      break;
    case 'DEEP_EXT_CHAT_AI':
      send({ type: 'chat-ai', text: msg.text, origin: msg.origin });
      break;
    case 'DEEP_EXT_TERM_KILL':
      send({ type: 'term-kill' }); // клиенту — убить процесс
      sendResponse({ ok: true });
      break;
    case 'DEEP_EXT_CHAT_ANSWER':
      send({ type: 'chat-answer', id: msg.id || '', text: String(msg.text || ''), cancelled: !!msg.cancelled });
      break;
    case 'SEND_SYSTEM_PROMPT':
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        sendResponse({ ok: false, error: 'нет связи с клиентом webai-agent — запустите его' });
        break;
      }
      send({ type: 'send-system-prompt', site: msg.site || '', id: msg.id || '' });
      sendResponse({ ok: true });
      break;
    case 'SEND_JSON_FIX_PROMPT':
      // Шлём текст напрямую в content-скрипт (тот же injectIntoChat, что и у
      // системного промта), не завися от версии клиента.
      injectIntoChat(String(msg.text || ''), msg.site || '').then((r) => {
        sendResponse({ ok: !!(r && r.ok), error: (r && r.error) || '' });
      }).catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
      return true;
    case 'START_CHAT_WATCH':
      ensureChatWatch().then(() => { watchState = true; chrome.storage.local.set({ watchState: true }).catch(() => {}); sendResponse({ ok: true }); }).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'STOP_CHAT_WATCH':
      stopChatWatch().then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'GET_WATCH_STATE':
      sendResponse({ on: watchState });
      break;
    case 'GET_ENABLED':
      sendResponse({ on: extEnabled });
      break;
    case 'SET_ENABLED':
      setEnabled(!!msg.on).then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
  }
});

// ------------------------------------------------------------------- старт

chrome.runtime.onInstalled.addListener(() => { loadUrl().then(connect); });
chrome.runtime.onStartup.addListener(() => { loadUrl().then(connect); });

try {
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === 'keepalive') {
      if (!ws || ws.readyState !== WebSocket.OPEN) connect();
      try { chrome.runtime.getPlatformInfo(() => {}); } catch (e) { /* ignore */ }
    }
  });
} catch (e) { /* ignore */ }

loadUrl().then(connect);
