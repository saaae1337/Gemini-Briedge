#!/usr/bin/env node
// Интеграционный тест 1.2.2: bridge-цикл клиент ↔ фейковое расширение.
// Сценарий:
//   1) chat-user → chat-ai с РАЗОРВАННЫМ agent-payload (кейс со скриншота:
//      блок закрыт посреди content, продолжение — текстом после блока).
//      Ожидаем: клиент восстанавливает styles.css/level.js, пишет файлы,
//      шлёт TOOL RESULTS со строкой «потеряно» по index.html.
//   2) chat-ai с done → chat-done.
// Выход 0 = все проверки пройдены.
const url = process.argv[2] || 'ws://127.0.0.1:8795';
const DIR = process.argv[3] || '/tmp/bridge_test';
import * as fs from 'node:fs';

const checks = { results: false, lost: false, stylesWritten: false, levelWritten: false, done: false };
let done = false;

function fail(msg) { console.error('[fake-ext] FAIL: ' + msg); process.exit(1); }

function connect() {
  const s = new WebSocket(url);
  globalThis.ws = s;
  s.onopen = () => {
    console.log('[fake-ext] connected');
    send({ type: 'ext-hello', version: '1.2.2-test' });
    setTimeout(step1, 300);
  };
  s.onmessage = onMessage;
  s.onerror = () => {};
  s.onclose = () => { if (!done) { setTimeout(connect, 800); } };
}

function send(o) { if (globalThis.ws && globalThis.ws.readyState === 1) globalThis.ws.send(JSON.stringify(o)); }

// Разорванный payload: content index.html оборван внутри блока,
// content styles.css + действие level.js + final — текстом после блока.
function brokenPayload() {
  return [
    'Записываем файлы.',
    '```agent',
    '{',
    '  "say": "Записываем файлы",',
    '  "actions": [',
    '    {',
    '      "tool": "write",',
    '      "path": "' + DIR + '/index.html",',
    '      "content": "<!DOCTYPE html>\\n<html lang=\\"en\\">\\n<head>\\n  <meta charset=\\',
    '    },',
    '    {',
    '      "tool": "write",',
    '      "path": "' + DIR + '/styles.css",',
    '```',
    '',
    '"content": ":root {\\n --bg-deep: #101923;\\n}\\n",',
    '    {',
    '      "tool": "write",',
    '      "path": "' + DIR + '/level.js",',
    '      "content": "console.log(\\"level\\");\\n",',
    '    }',
    '  ],',
    '  "final": true',
  '}',
    '',
  ].join('\n');
}

function step1() {
  console.log('[fake-ext] → chat-user + разорванный chat-ai');
  send({ type: 'chat-user', text: 'создай файлы проекта' });
  send({ type: 'chat-ai', site: 'https://aistudio.google.com', text: brokenPayload() });
}

function onMessage(ev) {
  const m = JSON.parse(ev.data);
  if (m.type === 'ping') { send({ type: 'pong' }); return; }
  if (m.type === 'chat-inject') {
    const t = String(m.text || '');
    console.log('[fake-ext] <- chat-inject (' + t.length + ' симв.): ' + t.split('\n')[0].slice(0, 90));
    if (t.includes('=== TOOL RESULTS')) {
      checks.results = true;
      if (t.includes('потеряно') && t.includes('index.html')) checks.lost = true;
      else fail('в TOOL RESULTS нет строки о потерянном index.html:\n' + t);
      if (t.includes('styles.css: записано')) checks.stylesWritten = true;
      else fail('styles.css не записан? TOOL RESULTS:\n' + t);
      if (t.includes('level.js: записано')) checks.levelWritten = true;
      else fail('level.js не записан? TOOL RESULTS:\n' + t);
      // шаг 2: модель «переотправила» недостающее и завершает задачу
      send({
        type: 'chat-ai',
        site: 'https://aistudio.google.com',
        text: '```agent\n{"say": "дополняю", "actions": [{"tool": "write", "path": "' + DIR + '/index.html", "content": "<html>ok</html>"}, {"tool": "done", "summary": "BRIDGE-E2E-OK"}], "final": true}\n```',
      });
    } else if (t.includes('автоисправл')) {
      fail('автоисправление не должно было включаться — salvage должен был восстановить действия');
    }
    return;
  }
  if (m.type === 'chat-done') {
    console.log('[fake-ext] <- chat-done: ' + m.text);
    if (String(m.text).includes('BRIDGE-E2E-OK')) checks.done = true;
    else fail('итог не содержит BRIDGE-E2E-OK: ' + m.text);
    // вердикт
    const css = fs.readFileSync(DIR + '/styles.css', 'utf8');
    if (!css.includes('--bg-deep: #101923;') || !css.includes('\n')) {
      fail('styles.css на диске повреждён (эскейпы не декодированы?): ' + JSON.stringify(css));
    }
    const js = fs.readFileSync(DIR + '/level.js', 'utf8');
    if (!js.includes('console.log("level");')) {
      fail('level.js на диске повреждён: ' + JSON.stringify(js));
    }
    const okAll = Object.values(checks).every(Boolean);
    console.log('[fake-ext] checks:', JSON.stringify(checks));
    console.log(okAll ? '[fake-ext] BRIDGE-E2E-PASSED' : '[fake-ext] BRIDGE-E2E-FAILED');
    done = true;
    process.exit(okAll ? 0 : 1);
  }
}

setTimeout(() => fail('таймаут теста (60 c), checks: ' + JSON.stringify(checks)), 60000);
connect();
