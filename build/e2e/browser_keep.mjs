// Держит Chromium с загруженным расширением до внешнего SIGKILL.
// Заранее открывает mock-страницу (активная вкладка — как у пользователя) и
// поднимает HTTP-порт 9919: POST /eval {"expr": "..."} для проверок состояния страницы.
import { chromium } from 'playwright';
import http from 'node:http';

const extDir = '/home/z/my-project/download/deep_ext/build/ext_stage';

const ctx = await chromium.launchPersistentContext('/tmp/pw-profile-e2e', {
  headless: false, // расширения — через xvfb-run в headed-режиме (официально поддерживаемый путь)
  args: [
    '--disable-extensions-except=' + extDir,
    '--load-extension=' + extDir,
    '--no-first-run',
    '--no-default-browser-check'
  ]
});

// mock-страница открыта ДО первой задачи — активная вкладка (сценарий пользователя)
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:9917', { waitUntil: 'domcontentloaded' });

const srv = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/eval') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const { expr } = JSON.parse(body);
        const val = await page.evaluate(expr);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: val === undefined ? null : val }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
      }
    });
  } else {
    res.writeHead(404);
    res.end();
  }
});
srv.listen(9919, '127.0.0.1');

console.log('BROWSER_READY');
setInterval(() => {}, 1000); // держим процесс живым
