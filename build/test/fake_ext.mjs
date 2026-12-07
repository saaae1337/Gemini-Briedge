// Тест протокола: фейковое расширение подключается к клиенту webai-agent
// и проходит агентный цикл (exec → TOOL RESULTS → done).
const url = process.argv[2] || 'ws://127.0.0.1:8790';
let ws = null;
let taskCount = 0;
let done = false;

function connect() {
  const s = new WebSocket(url);
  ws = s;
  s.onopen = () => {
    console.log('[fake-ext] connected');
    send({ type: 'ext-hello', version: '1.0.0-test' });
  };
  s.onmessage = onMessage;
  s.onerror = () => {};
  s.onclose = () => {
    if (!done) { setTimeout(connect, 1000); }
  };
}

function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

function onMessage(ev) {
  const m = JSON.parse(ev.data);
  console.log('[fake-ext] <-', m.type, m.id || '');
  if (m.type === 'ping') { send({ type: 'pong' }); return; }
  if (m.type === 'task') {
    taskCount++;
    if (m.prompt.includes('ЗАДАЧА ОТ ПОЛЬЗОВАТЕЛЯ')) {
      // с намеровыми запятыми — заодно тестируем устойчивый парсинг JSON
      respond(m.id, "Сейчас выполню команду.\n```agent\n{\"say\":\"запускаю echo\",\"actions\":[{\"tool\":\"exec\",\"cmd\":\"echo fake-ok\"},],\"final\":false}\n```");
    } else if (m.prompt.includes('TOOL RESULTS')) {
      const contains = m.prompt.includes('fake-ok');
      console.log('[fake-ext] tool results contains echo output:', contains);
      if (!contains) { console.error('[fake-ext] FAIL: output missing'); process.exit(1); }
      respond(m.id, "Готово!\n```agent\n{\"say\":\"всё выполнено\",\"actions\":[{\"tool\":\"done\",\"summary\":\"FAKE-E2E-OK агент отработал, результатов:1\"}],\"final\":true}\n```");
    } else {
      respond(m.id, 'unexpected prompt: ' + m.prompt.slice(0, 120));
    }
  }
}

function respond(id, text) { send({ type: 'task-result', id, ok: true, text }); }

connect();
setTimeout(() => { console.error('[fake-ext] TIMEOUT'); process.exit(1); }, 90000);
