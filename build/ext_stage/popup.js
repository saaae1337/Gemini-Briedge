// WebAI Agent Bridge — popup (DeepSeek / ChatGPT / Google AI Mode)
const $ = (id) => document.getElementById(id);

// Расширение доступно на chat.deepseek.com, chatgpt.com/chat.openai.com и Google AI Mode — иначе показываем заглушку
// и скрываем всё управление, чтобы нельзя было случайно настроить его не там.
// Режим «техническая страница расширений браузера» (chrome://extensions и
// аналоги в других Chromium-браузерах). Управление серверами, тумблер и тест
// связи работают, а кнопки наблюдения и системного промта скрыты — им нужен
// content-скрипт, а он на внутренних страницах браузера не внедряется.
function showExtensionPageMode() {
  const body = $('body');
  if (!body) return;
  const siteName = body.querySelector('.site-name');
  if (siteName) {
    siteName.textContent = 'страница расширений браузера';
    siteName.style.color = '#67b8ff';
  }
  const hint = body.querySelector('.hint');
  if (hint) hint.textContent = 'На этой странице работают: список серверов (добавить/изменить/удалить/переключить), проверка связи и тумблер включения расширения. Наблюдение и системный промт — только на chat.deepseek.com, потому что внутренние страницы браузера не принимают content-скрипты.';
  // скрываем кнопки, которым нужен content-скрипт
  const sys = $('sysprompt'); if (sys) sys.style.display = 'none';
  const fix = $('jsonfix'); if (fix) fix.style.display = 'none';
  const watch = $('watch'); if (watch) watch.style.display = 'none';
}

function showNotDeepseek() {
  const body = $('body');
  if (body) body.classList.add('off');
  const power = $('power-row');
  if (power) power.style.display = 'none';
  const warn = document.createElement('div');
  warn.id = 'wrong-site';
  warn.style.cssText = 'padding:16px 14px;font-size:12.5px;color:#f0b84a;line-height:1.5';
  warn.textContent = 'Расширение работает только на chat.deepseek.com, chatgpt.com и Google AI Mode. Откройте поддерживаемый чат и нажмите иконку там.';
  document.body.appendChild(warn);
}

function setStatus(on, text) {
  $('dot').className = on ? 'dot-on' : 'dot-off pulse';
  $('conn-text').textContent = text;
}

function showTest(text, cls) {
  const res = $('test-result');
  res.classList.remove('hidden');
  res.className = cls || '';
  res.textContent = text;
}

function renderEnabled(on) {
  $('power').classList.toggle('on', !!on);
  $('power-label').textContent = on ? 'Расширение включено' : 'Расширение выключено';
  $('power-label').classList.toggle('on', !!on);
  $('body').classList.toggle('off', !on);
}

function refreshEnabled() {
  chrome.runtime.sendMessage({ type: 'GET_ENABLED' }, (r) => {
    if (chrome.runtime.lastError || !r) { renderEnabled(true); return; }
    renderEnabled(!!r.on);
  });
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (s) => {
    if (chrome.runtime.lastError) return;
    setStatus(s.connected, s.connected ? 'клиент подключён (' + s.url + ')' : 'нет связи с клиентом — запустите webai-agent');
    // поле ввода адреса заменено списком серверов — здесь ничего не заполняем
  });
}

function setWatchBtn(on) {
  const b = $('watch');
  if (!b) return;
  b.textContent = on ? 'Выключить наблюдение' : 'Включить наблюдение';
  b.classList.toggle('primary', !on);
  b.dataset.on = on ? '1' : '0';
}

function refreshWatch() {
  chrome.runtime.sendMessage({ type: 'GET_WATCH_STATE' }, (r) => {
    if (chrome.runtime.lastError || !r) return;
    setWatchBtn(!!r.on);
  });
}

$('power').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'GET_ENABLED' }, (r) => {
    const on = !(r && r.on);
    chrome.runtime.sendMessage({ type: 'SET_ENABLED', on }, (resp) => {
      if (chrome.runtime.lastError) return;
      renderEnabled(on);
      showTest(on ? 'Расширение включено.' : 'Расширение выключено — весь функционал остановлен.', 'ok');
      if (on) { refreshWatch(); refresh(); }
    });
  });
});

// --------------------------------------------------------------- серверы
// Список серверов хранится в chrome.storage.local под ключом 'servers'
// в виде [{name, host, port}], активный — под 'activeServer' (host:port).
function serverUrl(s) { return 'ws://' + s.host + ':' + s.port; }

function renderServers(servers, activeKey) {
  const list = $('srv-list');
  list.innerHTML = '';
  if (!servers.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'font-size:11.5px;color:#64748b;padding:4px 0';
    empty.textContent = 'нет серверов — добавьте ниже';
    list.appendChild(empty);
    return;
  }
  for (const s of servers) {
    const key = s.host + ':' + s.port;
    const item = document.createElement('div');
    item.className = 'srv-item' + (key === activeKey ? ' active' : '');
    item.dataset.active = (key === activeKey) ? '1' : '0';
    item.innerHTML = '<div class="srv-info">'
      + '<div class="srv-name"></div>'
      + '<div class="srv-addr"></div>'
      + '</div>'
      + '<button class="srv-edit" title="редактировать">✎</button>'
      + '<button class="srv-del" title="удалить">×</button>';
    item.querySelector('.srv-name').textContent = s.name || (s.host + ':' + s.port);
    item.querySelector('.srv-addr').textContent = serverUrl(s);
    item.addEventListener('click', (e) => {
      if (e.target.closest('.srv-del') || e.target.closest('.srv-edit')) return;
      chrome.runtime.sendMessage({ type: 'SET_SERVER', server: s }, () => { refresh(); refreshServers(); });
    });
    item.querySelector('.srv-del').addEventListener('click', (e) => {
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: 'DEL_SERVER', key }, () => refreshServers());
    });
    item.querySelector('.srv-edit').addEventListener('click', (e) => {
      e.stopPropagation();
      showEditForm(list, item, s);
    });
    list.appendChild(item);
  }
}

// Inline-редактирование записи: карточка заменяется формой name/host/port.
function showEditForm(list, item, s) {
  const form = document.createElement('div');
  form.className = 'srv-add';
  form.style.marginTop = '0';
  form.innerHTML = '<input class="e-name" type="text" placeholder="Название" maxlength="32">'
    + '<div class="srv-row2">'
    + '  <input class="e-host" type="text" placeholder="IP или хост" spellcheck="false">'
    + '  <input class="e-port" type="number" placeholder="Порт" min="1" max="65535">'
    + '  <button class="btn primary e-save" style="flex:0 0 36px;padding:0" title="сохранить">✓</button>'
    + '  <button class="btn e-cancel" style="flex:0 0 36px;padding:0" title="отмена">✗</button>'
    + '</div>';
  form.querySelector('.e-name').value = s.name || '';
  form.querySelector('.e-host').value = s.host;
  form.querySelector('.e-port').value = s.port;
  item.replaceWith(form);
  form.querySelector('.e-host').focus();

  const cancel = () => { form.replaceWith(item); };
  form.querySelector('.e-cancel').addEventListener('click', cancel);

  const save = () => {
    const name = form.querySelector('.e-name').value.trim();
    const host = form.querySelector('.e-host').value.trim();
    const port = parseInt(form.querySelector('.e-port').value, 10);
    if (!host) { showTest('Укажите IP/хост сервера.', 'err'); return; }
    if (!port || port < 1 || port > 65535) { showTest('Порт должен быть 1..65535.', 'err'); return; }
    const server = { name: name || (host + ':' + port), host, port };
    const newKey = host + ':' + port;
    const oldKey = s.host + ':' + s.port;
    // сохраняем «был ли этот сервер активным» — редактирование не должно
    // переключать соединение, если правим неактивную запись
    const wasActive = (item.dataset.active === '1');
    const applyAdd = () => {
      chrome.runtime.sendMessage({ type: 'ADD_SERVER', server, keepActive: !wasActive }, () => {
        refresh();
        refreshServers();
      });
    };
    if (newKey !== oldKey) {
      // host/port сменились — удаляем старую запись, затем добавляем новую
      chrome.runtime.sendMessage({ type: 'DEL_SERVER', key: oldKey }, () => applyAdd());
    } else {
      applyAdd();
    }
    showTest('Сервер обновлён: ' + serverUrl(server), 'ok');
  };
  form.querySelector('.e-save').addEventListener('click', save);
  ['e-name', 'e-host', 'e-port'].forEach((cls) => {
    form.querySelector('.' + cls).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
  });
}

function refreshServers() {
  chrome.runtime.sendMessage({ type: 'GET_SERVERS' }, (r) => {
    if (chrome.runtime.lastError || !r) return;
    renderServers(r.servers || [], r.activeKey || '');
  });
}

$('srv-add-btn').addEventListener('click', () => {
  const name = $('srv-name').value.trim();
  const host = $('srv-host').value.trim();
  const port = parseInt($('srv-port').value, 10);
  if (!host) { showTest('Укажите IP/хост сервера.', 'err'); return; }
  if (!port || port < 1 || port > 65535) { showTest('Порт должен быть 1..65535.', 'err'); return; }
  const server = { name: name || (host + ':' + port), host, port };
  chrome.runtime.sendMessage({ type: 'ADD_SERVER', server }, (r) => {
    if (chrome.runtime.lastError) { showTest('Не добавилось: ' + chrome.runtime.lastError.message, 'err'); return; }
    $('srv-name').value = '';
    $('srv-host').value = '';
    refreshServers();
    refresh();
    showTest('Сервер добавлен и выбран: ' + serverUrl(server), 'ok');
  });
});

// Enter в полях добавления — тоже добавление
['srv-name', 'srv-host', 'srv-port'].forEach((id) => {
  $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('srv-add-btn').click(); } });
});

$('sysprompt').addEventListener('click', () => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const site = (tabs && tabs[0] && tabs[0].url) || '';
    chrome.runtime.sendMessage({ type: 'SEND_SYSTEM_PROMPT', site }, (r) => {
      if (chrome.runtime.lastError) { showTest('Не удалось: ' + chrome.runtime.lastError.message, 'err'); return; }
      if (!r || !r.ok) { showTest('Не отправлено: ' + ((r && r.error) || 'нет связи с клиентом webai-agent'), 'err'); return; }
      showTest('Системный промт отправлен (с режимом Thinking!). Ждите ответа «готов» (DeepSeek/ChatGPT) / «OK» (Google) — подтверждение придёт с блоками <chat_thinking>, так задумано. Затем пишите задачи.', 'ok');
    });
  });
});

// Текст «исправление ответа ИИ на JSON» — дублируем здесь, чтобы кнопка
// работала напрямую через background → content, не завися от версии клиента.
const JSON_FIX_TEXT = 'ты это списываешь в `команда`, когда я прошу выполнять это в БЛОКЕ ```agent';

$('jsonfix').addEventListener('click', () => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const site = (tabs && tabs[0] && tabs[0].url) || '';
    chrome.runtime.sendMessage({ type: 'SEND_JSON_FIX_PROMPT', site, text: JSON_FIX_TEXT }, (r) => {
      if (chrome.runtime.lastError) { showTest('Не удалось: ' + chrome.runtime.lastError.message, 'err'); return; }
      if (!r || !r.ok) { showTest('Не отправлено: ' + ((r && r.error) || 'не удалось отправить'), 'err'); return; }
      showTest('Запрос «исправление ответа ИИ на JSON» отправлен.', 'ok');
    });
  });
});

$('watch').addEventListener('click', () => {
  const on = $('watch').dataset.on === '1';
  const type = on ? 'STOP_CHAT_WATCH' : 'START_CHAT_WATCH';
  chrome.runtime.sendMessage({ type }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) {
      showTest((on ? 'Не выключилось: ' : 'Не включилось: ') + ((r && r.error) || chrome.runtime.lastError?.message || '?'), 'err');
      return;
    }
    setWatchBtn(!on);
    showTest(on ? 'Наблюдение выключено.' : 'Наблюдение включено.', 'ok');
  });
});

$('test').addEventListener('click', () => {
  showTest('проверяем…', '');
  chrome.runtime.sendMessage({ type: 'ECHO_TEST' }, () => void chrome.runtime.lastError);
  const handler = (msg) => {
    if (msg && msg.type === 'echo-test-result') {
      chrome.runtime.onMessage.removeListener(handler);
      showTest(msg.ok ? '✔ ' + msg.text : '✖ ' + (msg.error || 'нет ответа'), msg.ok ? 'ok' : 'err');
    }
  };
  chrome.runtime.onMessage.addListener(handler);
  setTimeout(() => {
    if ($('test-result').textContent === 'проверяем…') showTest('✖ клиент не ответил — он запущен?', 'err');
  }, 3000);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'DEEP_EXT_STATUS') {
    // игнорируем сообщения без поля connected — иначе покажем ложное «нет связи»
    if (typeof msg.connected !== 'boolean') return;
    setStatus(msg.connected, msg.connected ? 'клиент подключён (' + msg.url + ')' : 'нет связи с клиентом');
  }
  if (msg && msg.type === 'ENABLED_CHANGED') {
    renderEnabled(!!msg.on);
  }
});

$('ver').textContent = '1.2.2';
// Универсальная проверка «это страница расширений браузера».
// Работает в любом Chromium-браузере: chrome://extensions, edge://extensions,
// brave://extensions, vivaldi://extensions, opera://extensions, browser://extensions
// (Яндекс), comet://extensions и т.п. — т.е. ЛЮБАЯ схема со словом extensions,
// плюс наши собственные chrome-extension:// страницы.
// Не считаем tech-страницами http(s):/file: — это обычные сайты.
function isExtensionPage(url) {
  if (!url) return false;
  // обычные сайты и локальные файлы — не tech-страницы
  if (/^(https?|file|ftp|data|blob):/i.test(url)) return false;
  // наши собственные страницы расширения
  if (url.startsWith('chrome-extension://') || url.startsWith('moz-extension://') || url.startsWith('safari-extension://')) return true;
  // Любая внутренняя схема <scheme>://extensions… — chrome, edge, brave,
  // vivaldi, opera, browser, comet, arc, yandex и т.п.
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*extensions/i.test(url)) return true;
  // На случай URL вида <scheme>://<host>/extensions (путь, а не хост)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && /\/extensions(\/|$|[?#])/i.test(url)) return true;
  return false;
}

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  if (chrome.runtime.lastError || !tabs || !tabs.length) { refreshEnabled(); refresh(); refreshWatch(); refreshServers(); return; }
  const url = tabs[0].url || '';
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { host = ''; }
  const isGoogle = host === 'google.com' && (url.indexOf('google.com/search') >= 0);
  const isChatGPT = host === 'chatgpt.com' || host === 'chat.openai.com';
  if (host === 'chat.deepseek.com' || isGoogle || isChatGPT) {
    // «Исправление ответа ИИ на JSON» — ТОЛЬКО для Google AI Mode.
    const fixRow = $('jsonfix-row');
    if (fixRow) fixRow.style.display = isGoogle ? '' : 'none';
    refreshEnabled(); refresh(); refreshWatch(); refreshServers();
    return;
  }
  if (isExtensionPage(url)) {
    showExtensionPageMode();
    refreshEnabled(); refresh(); refreshServers();
    return;
  }
  showNotDeepseek();
});
