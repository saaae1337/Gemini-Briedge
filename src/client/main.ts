// WebAI Agent Bridge — консольный клиент (агент).
// Запускает WebSocket-сервер для расширения, принимает промты из консоли,
// отправляет их в браузер (веб-ИИ), парсит ответ ИИ, выполняет действия
// (exec / read / write / edit / sleep / ask) и возвращает результат.

declare const Bun: any;

import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

const VERSION = '1.2.0';
const CONFIG_FILE = 'webai-agent.json';

// Клиент — долгоживущий процесс, в котором по определению случаются сбои
// (неожиданное закрытие пайпа, EPIPE при печати в терминал, ошибка дочернего
// процесса и т.п.). Без этих обработчиков ЛЮБОЙ uncaughtException или
// unhandledRejection мгновенно завершает процесс — именно это пользователь
// видел как «клиент перезапускается при долгих apt/сборках».
// Логируем и продолжаем работать.
try {
  process.on('uncaughtException', (e: any) => {
    try { appLog('UNCAUGHT: ' + (e && (e.stack || e.message) || String(e))); } catch (e2) { /* ignore */ }
    try { process.stderr.write('\n[webai-agent] необработанная ошибка (продолжаю): ' + (e && e.message || e) + '\n'); } catch (e2) { /* ignore */ }
  });
  process.on('unhandledRejection', (reason: any) => {
    try { appLog('UNHANDLED REJECTION: ' + (reason && (reason.stack || reason.message) || String(reason))); } catch (e2) { /* ignore */ }
    try { process.stderr.write('\n[webai-agent] необработанный rejection (продолжаю): ' + (reason && reason.message || reason) + '\n'); } catch (e2) { /* ignore */ }
  });
  process.on('SIGPIPE', () => { /* игнорим: пайп закрыт — не повод умирать */ });
} catch (e) { /* ignore */ }

// ------------------------------------------------------------------ цвета
let C = { dim: '', reset: '', cyan: '', green: '', red: '', yellow: '', bold: '', gray: '' };
function initColors(noColor: boolean) {
  if (noColor || !process.stdout.isTTY || process.env.NO_COLOR) {
    C = { dim: '', reset: '', cyan: '', green: '', red: '', yellow: '', bold: '', gray: '' };
  } else {
    C = {
      dim: '\x1b[2m', reset: '\x1b[0m', cyan: '\x1b[36m', green: '\x1b[32m',
      red: '\x1b[31m', yellow: '\x1b[33m', bold: '\x1b[1m', gray: '\x1b[90m'
    };
  }
}

// ------------------------------------------------------------------ символы
// Windows-консоль (conhost/растровый шрифт) не рисует ⚠✅✖▸↳❓ — квадратики.
let S = { warn: '⚠', ok: '✅', err: '✖', act: '▸', prog: '↳', ask: '❓' };
if (process.platform === 'win32') {
  S = { warn: '!', ok: '[OK]', err: '[X]', act: '>', prog: '>', ask: '?' };
}

// ------------------------------------------------------------------ конфиг
interface Config {
  port: number;
  site: string;
  mode: 'auto' | 'confirm';
  maxSteps: number;      // лимит шагов агентного цикла; 0 = без лимита
  reqDelay: number;      // пауза между запросами к ИИ, сек (0 = без паузы)
  execTimeout: number;   // сек (по умолчанию 1800 = 30 мин — apt/сборки)
  maxWaitMs: number;     // таймаут ответа ИИ, мс
  logFile: string;       // путь к журналу ('' → webai-agent.log рядом с запуском)
  noColor: boolean;
  chatPollMs: number;    // период опроса чата расширением, мс
  configVersion: number; // 2: лимит шагов снят (0 = без лимита); 3: bridge-режим
}

const SITE_ALIASES: Record<string, string> = {
  deepseek: 'https://chat.deepseek.com',
  chatgpt: 'https://chatgpt.com',
  gpt: 'https://chatgpt.com',
  claude: 'https://claude.ai',
  gemini: 'https://gemini.google.com',
  kimi: 'https://www.kimi.com',
  grok: 'https://grok.com',
  qwen: 'https://chat.qwen.ai',
  poe: 'https://poe.com'
};

function loadConfig(): Config {
  const cfg: Config = {
    port: 8765, site: SITE_ALIASES.deepseek, mode: 'auto',
    maxSteps: 0, reqDelay: 3, execTimeout: 1800, maxWaitMs: 300000,
    logFile: '', noColor: false,
    chatPollMs: 2500,
    configVersion: 3
  };
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw: any = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      // миграция конфигов v1: 15 было старым дефолтом лимита шагов —
      // снимаем его (0 = без лимита); явно заданное позже число уважается
      if (!raw.configVersion && raw.maxSteps === 15) {
        raw.maxSteps = 0;
        console.log('  [конфиг] maxSteps 15 (старое значение по умолчанию) → 0 (без лимита)');
      }
      Object.assign(cfg, raw);
      if (!cfg.chatPollMs || cfg.chatPollMs < 500) cfg.chatPollMs = 2500;
      cfg.configVersion = 3;
    }
  } catch (e) { /* повреждённый конфиг — берём дефолты */ }
  return cfg;
}

function saveConfig(cfg: Config) {
  const { noColor, ...rest } = cfg;
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(rest, null, 2) + '\n'); } catch (e) { /* ignore */ }
}

function parseArgs(cfg: Config) {
  const argv = process.argv.slice(2);
  const opts: any = { noLog: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--port': cfg.port = parseInt(next(), 10) || cfg.port; break;
      case '--site': {
        const v = next();
        cfg.site = normalizeSite(v) || cfg.site;
        break;
      }
      case '--mode': cfg.mode = next() === 'confirm' ? 'confirm' : 'auto'; break;
      case '--steps': {
        const n = parseInt(next(), 10);
        if (!isNaN(n) && n >= 0) cfg.maxSteps = n;
        break;
      }
      case '--timeout': cfg.execTimeout = parseInt(next(), 10) || cfg.execTimeout; break;
      case '--delay': cfg.reqDelay = Math.max(0, parseInt(next(), 10) || 0); break;
      case '--maxwait': cfg.maxWaitMs = (parseInt(next(), 10) || 300) * 1000; break;
      case '--log': cfg.logFile = String(next() || ''); break;
      case '--no-log': opts.noLog = true; break;
      case '--no-color': cfg.noColor = true; break;
      case '--chat-poll': cfg.chatPollMs = Math.max(500, parseInt(next(), 10) || 2500); break;
      case '--version': case '-v': console.log('webai-agent ' + VERSION); process.exit(0);
    }
  }
  return opts;
}

function normalizeSite(v: string): string | null {
  if (!v) return null;
  const al = SITE_ALIASES[v.toLowerCase()];
  if (al) return al;
  try {
    const u = new URL(v.startsWith('http') ? v : 'https://' + v);
    return u.origin;
  } catch (e) { return null; }
}

const cfg = loadConfig();
const opts = parseArgs(cfg);
initColors(cfg.noColor);

// ------------------------------------------------------------ websocket-сервер
let extSock: any = null;          // соединение расширения
let extHello: any = null;         // {version, ...}
let lastMsgAt = 0;
let taskSeq = 0;
const pendingTasks = new Map<string, (r: any) => void>();
const pendingEcho = new Map<string, (r: any) => void>();

const outbox: any[] = []; // сообщения расширению, ждущие переподключения
function sendToExt(obj: any) {
  if (extSock) {
    try { extSock.send(JSON.stringify(obj)); return true; } catch (e) { /* ignore */ }
  }
  // в bridge критично не потерять chat-inject (результаты инструментов)
  if (obj && (obj.type === 'chat-inject' || obj.type === 'chat-ask' || obj.type === 'chat-ask-close')) {
    outbox.push(obj);
    if (outbox.length > 20) outbox.shift();
  }
  return false;
}

function flushOutbox() {
  if (!extSock || !outbox.length) return;
  const items = outbox.splice(0, outbox.length);
  for (const obj of items) {
    try { extSock.send(JSON.stringify(obj)); } catch (e) { outbox.push(obj); break; }
  }
  if (items.length) logDim('  [ws] отправлено отложенных сообщений: ' + items.length);
}

function extConnected() { return !!extSock; }

// ------------------------------------------------------- bridge (чат-режим)
// Клиент = чистый WS-сервер-исполнитель. Расширение само наблюдает за чатом
// (DeepSeek и др.), ловит новые сообщения пользователя и стабилизированные
// ответы ИИ, присылает их сюда. Если ответ содержит ```agent — исполняем и
// отдаём результаты обратно, расширение печатает их как новое сообщение в чат.
let pendingChatAsk: { id: string; resolve: (s: string) => void } | null = null;
let askSeq = 0;
let bridgeReady = false;
let bridgeLastAiHash = '';
let bridgeStep = 0;

function simpleHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
  return h.toString(36) + ':' + s.length;
}

function stripAnsi(s: string): string {
  return String(s || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function bridgePush(level: string, text: string) {
  sendToExt({ type: 'chat-log', level, text: stripAnsi(text) });
}

const bridgeUi: UiBridge = {
  step(n, max) {
    console.log(C.dim + `  [шаг ${n}${max > 0 ? '/' + max : ''}] → чат` + C.reset);
    bridgePush('step', max > 0 ? `[шаг ${n}/${max}]` : `[шаг ${n}]`);
  },
  say(t) { console.log(C.dim + '  ' + t + C.reset); appLog('  ' + t); bridgePush('say', t); },
  progress(_t) { /* нет индикатора в чате */ },
  // в панель лога не дублируем: команда видна в результате (toolResult)
  tool(label) { console.log('  ' + C.cyan + S.act + ' ' + label + C.reset); appLog('  ' + S.act + ' ' + label); },
  toolResult(detail) {
    const clean = stripAnsi(String(detail));
    console.log('    ' + C.gray + clean + C.reset); appLog('    ' + clean); bridgePush('detail', clean);
  },
  final(t) { console.log(C.bold + 'ИИ: ' + C.reset + t); appLog('ИИ: ' + t); bridgePush('final', t); },
  warn(t) { warn(t); bridgePush('warn', t); },
  error(t) { err(t); bridgePush('error', t); },
  done(summary, steps) {
    console.log('\n' + S.ok + ' ЗАДАЧА ВЫПОЛНЕНА  (шагов: ' + steps + ')');
    console.log(summary + '\n');
    appLog(`ЗАДАЧА ВЫПОЛНЕНА (шагов: ${steps}): ` + summary);
    bridgePush('done', summary);
    // показываем модальное окно «Задача выполнена» по центру вкладки ИИ
    sendToExt({ type: 'chat-done', text: String(summary || 'задача завершена') });
  },
  ask(t) {
    const askId = 'ask' + (++askSeq);
    console.log(C.yellow + S.ask + ' вопрос ИИ: ' + t + C.reset);
    // окно вопроса само покажет текст; в лог пишем одну понятную строку
    bridgePush('ask', '❓ ИИ спрашивает: ' + String(t || ''));
    sendToExt({ type: 'chat-ask', id: askId, text: t });
    return new Promise((res) => { pendingChatAsk = { id: askId, resolve: res }; });
  },
  async confirm(label) {
    const ans = await bridgeUi.ask('подтвердить «' + label + '»? (да/нет)');
    return /^(y|yes|д|да)/i.test(String(ans).trim());
  }
};

function onChatState(msg: any) {
  if (!bridgeReady && msg && msg.origin) {
    bridgeReady = true;
    logDim('  [bridge] наблюдение за чатом: ' + msg.origin);
  }
}

function onChatUser(msg: any) {
  const text = String(msg.text || '');
  if (!text) return;
  if (pendingChatAsk) {
    const f = pendingChatAsk;
    pendingChatAsk = null;
    sendToExt({ type: 'chat-ask-close', id: f.id });
    logDim('  [bridge] ответ пользователя: ' + text.slice(0, 200));
    f.resolve(text);
    return;
  }
  // реальное сообщение пользователя — новое задание
  bridgeStep = 0;
  bridgeLastAiHash = '';
  appLog('[chat user] ' + text.slice(0, 500));
  logDim('  [bridge] новое сообщение пользователя → ждём ответ ИИ');
}

async function onChatAi(msg: any) {
  const text = String(msg.text || '');
  if (!text) return;
  const hash = simpleHash(text);
  if (hash === bridgeLastAiHash) return;
  bridgeLastAiHash = hash;
  const parsed = parseAgentResponse(text);
  if (!parsed) {
    logDim('  [bridge] обычный ответ ИИ (без блока agent) — показываю');
    return;
  }
  bridgeStep++;
  if (parsed.say) { logDim('  [bridge] ' + parsed.say); }
  cancelRequested = false;
  const ex = await executeActions(parsed.actions, bridgeUi);
  if (ex.done) {
    logDim('  [bridge] задача завершена');
    bridgeUi.done(ex.doneSummary, bridgeStep);
    return;
  }
  if (ex.cancelled) { logDim('  [bridge] отменено'); return; }
  const resultsPrompt = `=== TOOL RESULTS (шаг ${bridgeStep}) ===\n` + ex.results.join('\n---\n')
    + '\n\nПродолжай работу по правилам. Если задача решена — верни done.';
  sendToExt({ type: 'chat-inject', text: resultsPrompt });
  logDim('  [bridge] результаты отправлены в чат');
}

function onChatAnswer(msg: any) {
  if (!pendingChatAsk) return;
  const f = pendingChatAsk;
  pendingChatAsk = null;
  const text = String(msg.text || '');
  logDim('  [bridge] ответ пользователя из окна вопроса: ' + text.slice(0, 200));
  f.resolve(text);
}

// Системный промт для Google AI Mode: та же логика исполнения/логов,
// но ИИ форматирует ответ строго как JSON-блок ```agent.
const GOOGLE_PREAMBLE = `Ты — форматер структурированных данных для локального парсера "webai-agent". На вход приходит запрос пользователя; на выходе ты возвращаешь ОДИН блок кода с JSON-описанием шагов. Парсер на стороне пользователя сам применит эти шаги, поэтому тебе не нужно выполнять их самому и не нужно проверять, есть ли у тебя доступ.

КРИТИЧНО: ты НЕ поисковик и НЕ обычный ассистент. Не ищи информацию в интернете, не выводи «быстрые ответы из интернета», не отказывайся фразами «я не могу», «у меня нет доступа», «не удаётся дать ответ на запрос». На любой запрос, где просят что-то узнать, проверить или сделать, ты возвращаешь ТОЛЬКО блок \`\`\`agent с JSON по формату ниже — не заменяй его на bash/python-код и не рассуждай о своих ограничениях.

ЗАПРЕЩЕНО писать фразы «Выполняю команды…», «Получаю…», «Проверяю…», «Запускаю…» БЕЗ блока \`\`\`agent сразу после них. Если пишешь такую фразу — ПОД НЕЙ ОБЯЗАТЕЛЬНО должен идти блок \`\`\`agent с JSON и действиями. Иначе парсер ничего не выполнит. Правило простое: обещал действие — сразу дал блок \`\`\`agent. Не хочешь давать блок — не пиши и слов о действии. Не выводи действие словом «команда», только блоком \`\`\`agent.

1. Каждый твой ответ состоит из краткого текста для пользователя и ОДНОГО блока кода \`\`\`agent с JSON-объектом:
{
  "say": "кратко: что ты делаешь",
  "actions": [ ...список действий... ],
  "final": false
}

2. Доступные действия (actions):
{"tool":"exec","cmd":"<консольная команда>"}
{"tool":"read","path":"<путь к файлу>"}
{"tool":"write","path":"<путь>","content":"<полное новое содержимое файла>"}
{"tool":"edit","path":"<путь>","find":"<точный фрагмент, существующий в файле>","replace":"<новый текст>","all":false}
{"tool":"append","path":"<путь>","content":"<текст, добавляемый в конец файла>"}
{"tool":"ls","path":"<папка>"}
{"tool":"sleep","sec":5}
{"tool":"ask","text":"<вопрос пользователю>"}
{"tool":"done","summary":"<итоговый ответ пользователю>"}

3. Результаты выполнения действий придут тебе СЛЕДУЮЩИМ сообщением в виде "=== TOOL RESULTS ===". НИКОГДА не придумывай вывод команд — жди реальные результаты.

4. Максимум 4 действия в одном ответе. Если задача полностью решена — верни действие done и "final": true.

5. Если сообщение пользователя — обычный вопрос или переписка и трогать компьютер не нужно, ответь обычным текстом БЕЗ блока agent: это финальный ответ.

=== РЕЖИМ РАБОТЫ ===
Пользователь пишет прямо в этот чат (веб-интерфейс ИИ в браузере: DeepSeek, ChatGPT или Google AI Mode). Твои ответы перехватываются локальным парсером: если в ответе есть блок \`\`\`agent — действия применяются на стороне пользователя, результаты возвращаются в этот же чат как обычное сообщение. Не проси пользователя копировать команды вручную и не ищи информацию в интернете.

Ответь одним словом: OK.`;

// Текст, который кнопка «Исправление ответа ИИ на JSON» отправляет в Google.
const JSON_FIX_TEXT = 'ты это списываешь в `команда`, когда я прошу выполнять это в БЛОКЕ ```agent';

const DEEPSEEK_PROMPT = GOOGLE_PREAMBLE.replace(/Ответь одним словом: OK\.\s*$/, 'Ответь одним словом: «готов».');

// Системный промт: Google AI Mode и DeepSeek — GOOGLE_PREAMBLE (DeepSeek получает копию);
// ChatGPT/OpenAI и прочие — DEEPSEEK_PROMPT (отличается только финальным словом).
function siteLabel(site?: string): string {
  const s = String(site || '');
  if (/google\.com/i.test(s)) return 'Google';
  if (/chatgpt\.com|chat\.openai\.com/i.test(s)) return 'ChatGPT';
  if (/deepseek/i.test(s)) return 'DeepSeek';
  return s || 'чат';
}

function sendSystemPrompt(site?: string, id?: string) {
  const isGoogle = /google\.com/i.test(String(site || ''));
  const prompt = isGoogle ? GOOGLE_PREAMBLE : DEEPSEEK_PROMPT;
  sendToExt({ type: 'chat-inject', text: prompt, site: site || '', id: id || '' });
  logDim('  [bridge] системный промт отправлен в чат (' + siteLabel(site) + ')');
}

// «Исправление ответа ИИ на JSON» — ТОЧНАЯ КОПИЯ логики системного промта,
// отличается только текст. (site/id прокидываются так же.)
function sendJsonFixPrompt(site?: string, id?: string) {
  const prompt = JSON_FIX_TEXT;
  sendToExt({ type: 'chat-inject', text: prompt, site: site || '', id: id || '' });
  logDim('  [bridge] исправление ответа ИИ на JSON отправлено в чат');
}

function startServer() {
  Bun.serve({
    port: cfg.port,
    fetch(req: any, server: any) {
      const ok = server.upgrade(req);
      if (ok) return;
      return new Response('WebAI Agent Bridge v' + VERSION + '\nWebSocket-сервер готов: ws://127.0.0.1:' + cfg.port + '\n', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
    },
    websocket: {
      open(ws: any) {
        extSock = ws;
        lastMsgAt = Date.now();
        logDim('  [ws] расширение подключилось');
        flushOutbox();
      },
      message(ws: any, data: string) {
        lastMsgAt = Date.now();
        let msg: any;
        try { msg = JSON.parse(data); } catch (e) { return; }
        switch (msg.type) {
          case 'ext-hello':
            extHello = msg;
            logDim('  [ws] расширение v' + (msg.version || '?') + ' готово');
            flushOutbox();
            break;
          case 'pong':
            break;
          case 'ping':
            sendToExt({ type: 'pong' });
            break;
          case 'task-progress':
            // клиент больше не инициирует задачи; прогресс не отображаем
            break;
          case 'task-result': {
            const cb = pendingTasks.get(msg.id);
            if (cb) { pendingTasks.delete(msg.id); cb(msg); }
            break;
          }
          case 'chat-state':
            onChatState(msg);
            break;
          case 'chat-user':
            onChatUser(msg);
            break;
          case 'chat-ai':
            onChatAi(msg);
            break;
          case 'chat-answer':
            onChatAnswer(msg);
            break;
          case 'term-kill':
            if (killCurrentTree()) { sendToExt({ type: 'term-end', code: null, killed: true }); logDim('  [term] команда убита по запросу (вся группа процессов)'); }
            break;
          case 'send-system-prompt':
            sendSystemPrompt(msg.site, msg.id);
            break;
          case 'send-json-fix-prompt':
            sendJsonFixPrompt(msg.site, msg.id);
            break;
          case 'echo-test':
            sendToExt({ type: 'echo-test-result', id: msg.id, ok: true, text: 'связь клиент ↔ расширение установлена' });
            break;
          case 'echo-test-result': {
            const cb = pendingEcho.get(msg.id);
            if (cb) { pendingEcho.delete(msg.id); cb(msg); }
            break;
          }
        }
      },
      close(ws: any) {
        if (extSock === ws) {
          extSock = null;
          extHello = null;
          logDim('  [ws] расширение отключилось — ожидание переподключения…');
          for (const [id, cb] of [...pendingTasks]) {
            pendingTasks.delete(id);
            cb({ ok: false, error: 'соединение с браузером потеряно' });
          }
        }
      }
    }
  });
}

// ------------------------------------------------------------------ инструменты
function shellCmd(cmd: string): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'cmd.exe', args: ['/d', '/s', '/c', cmd] };
  return { file: '/bin/sh', args: ['-c', cmd] };
}

function truncate(s: string, max: number, tail = false) {
  if (s.length <= max) return s;
  return (tail ? '…(начало обрезано)…\n' + s.slice(-max) : s.slice(0, max) + '\n…(обрезано, всего ' + s.length + ' симв.)');
}

async function runTool(action: any, ui?: UiBridge): Promise<{ marker?: string; text: string; confirm?: string }> {
  const tool = String(action.tool || '');
  try {
    switch (tool) {
      case 'exec': {
        const cmd = String(action.cmd || action.command || '');
        if (!cmd) return { text: 'Ошибка: пустая команда exec.' };
        // pty (script) по умолчанию: иначе apt/sdkmanager/pip/npm буферизуют
        // вывод блоками и терминал оживает только в конце. action.pty = false — выключить.
        const usePty = HAS_SCRIPT && action.pty !== false;
        const sh = usePty
          ? { file: 'script', args: ['-qec', cmd, '/dev/null'] }
          : shellCmd(cmd);
        // Асинхронный spawn: не блокирует event loop, поэтому WS-heartbeat
        // продолжает отвечать, пока команда выполняется (долгие сборки не рвут связь).
        // Вывод стримится в терминал расширения в реальном времени.
        const res = await new Promise<any>((resolve) => {
          let out = '';
          let killed = false;
          let child: any;
          try {
            child = spawn(sh.file, sh.args, {
              cwd: process.cwd(),
              env: usePty ? { ...process.env, TERM: 'xterm-256color' } : { ...process.env },
              detached: process.platform !== 'win32',
              stdio: ['ignore', 'pipe', 'pipe']
            });
          } catch (e: any) {
            resolve({ error: e, code: null, out: '' });
            return;
          }
          currentChild = child;
          sendToExt({ type: 'term-cmd', cmd });
          const timer = setTimeout(() => {
            killed = true;
            killCurrentTree();
          }, cfg.execTimeout * 1000);
          // Троттлинг: apt/сборки сыпят тысячи строк в секунду. Собираем чанки
          // и отправляем раз в ~120 мс одним куском — иначе WS и расширение
          // захлёбываются и терминал подвисает.
          let termBuf = '';
          let termTimer: any = null;
          const flushTerm = () => {
            if (!termBuf) return;
            // pty добавляет \r в вывод — сворачиваем прогресс-бары в последнюю строку
            const cleaned = usePty ? processCarriageReturns(termBuf) : termBuf;
            if (cleaned) sendToExt({ type: 'term-out', text: cleaned });
            termBuf = '';
          };
          const push = (chunk: string) => {
            if (out.length < 32 * 1024 * 1024) out += chunk;
            termBuf += chunk;
            if (!termTimer) termTimer = setTimeout(() => { termTimer = null; flushTerm(); }, 120);
          };
          child.stdout.on('data', (d: any) => push(String(d)));
          child.stderr.on('data', (d: any) => push(String(d)));
          child.on('error', (e: any) => {
            clearTimeout(timer);
            if (termTimer) { clearTimeout(termTimer); termTimer = null; }
            flushTerm();
            currentChild = null;
            sendToExt({ type: 'term-end', code: -1, killed: false });
            resolve({ error: e, code: null, out });
          });
          child.on('close', (code: any) => {
            clearTimeout(timer);
            if (termTimer) { clearTimeout(termTimer); termTimer = null; }
            flushTerm();
            currentChild = null;
            sendToExt({ type: 'term-end', code: killed ? null : code, killed });
            resolve({ code: killed ? null : code, out, killed });
          });
        });
        if (res.error) {
          return { text: `exec "${cmd}": не удалось выполнить (${res.error.code || res.error.message}; возможно, таймаут ${cfg.execTimeout} c)` };
        }
        let out = String(res.out || '').trim();
        out = truncate(out, 12000, true);
        if (res.killed) {
          return { text: `exec "${cmd}": таймаут ${cfg.execTimeout} c — процесс убит${out ? '\n' + out : ''}` };
        }
        return { text: `exec "${cmd}" → exit=${res.code}${out ? '\n' + out : '(без вывода)'}`, confirm: cmd };
      }
      case 'read': {
        const p = String(action.path || '');
        const buf = fs.readFileSync(p);
        if (buf.includes(0)) return { text: `read ${p}: бинарный файл, ${buf.length} байт (содержимое не показывается)` };
        const s = buf.toString('utf8');
        return { text: `read ${p} (${buf.length} байт):\n${truncate(s, 30000)}`, confirm: p };
      }
      case 'write': {
        const p = String(action.path || '');
        const content = String(action.content ?? '');
        fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
        fs.writeFileSync(p, content, 'utf8');
        return { text: `write ${p}: записано ${Buffer.byteLength(content, 'utf8')} байт`, confirm: p };
      }
      case 'edit': {
        const p = String(action.path || '');
        const find = String(action.find ?? '');
        const replace = String(action.replace ?? '');
        if (!find) return { text: `edit ${p}: ошибка — пустой find` };
        const s = fs.readFileSync(p, 'utf8');
        let count = 0;
        let out: string;
        const positions: number[] = [];
        if (action.all) {
          // собираем позиции всех вхождений в исходнике (для номеров строк)
          let from = 0;
          while (true) {
            const idx = s.indexOf(find, from);
            if (idx < 0) break;
            positions.push(idx);
            from = idx + find.length;
          }
          out = s.split(find).join(replace);
          count = positions.length;
        } else {
          const idx = s.indexOf(find);
          if (idx < 0) return { text: `edit ${p}: ошибка — фрагмент не найден:\n---\n${truncate(find, 400)}\n---` };
          positions.push(idx);
          out = s.slice(0, idx) + replace + s.slice(idx + find.length);
          count = 1;
        }
        fs.writeFileSync(p, out, 'utf8');

        // Формируем подробный отчёт: где (строка исходника) и что на что менялось.
        const lineOf = (text: string, pos: number): number => {
          let n = 1;
          for (let i = 0; i < pos && i < text.length; i++) if (text[i] === '\n') n++;
          return n;
        };
        const fmt = (frag: string, prefix: string): string => {
          const parts = String(frag).replace(/\r/g, '').split('\n');
          return parts.map((l) => prefix + ' ' + l).join('\n');
        };
        const showMax = 5;
        const lines: string[] = [`edit ${p}: заменено вхождений ${count}`];
        for (const pos of positions.slice(0, showMax)) {
          lines.push(`  строка ${lineOf(s, pos)}:`);
          lines.push(fmt(find, '  -'));
          lines.push(fmt(replace === '' ? '(удалено)' : replace, '  +'));
        }
        if (positions.length > showMax) {
          lines.push(`  …ещё ${positions.length - showMax} вхождений не показано`);
        }
        return { text: lines.join('\n'), confirm: p };
      }
      case 'append': {
        const p = String(action.path || '');
        const content = String(action.content ?? '');
        fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
        fs.appendFileSync(p, content, 'utf8');
        return { text: `append ${p}: добавлено ${Buffer.byteLength(content, 'utf8')} байт`, confirm: p };
      }
      case 'ls': {
        const p = String(action.path || '.');
        const ents = fs.readdirSync(p, { withFileTypes: true });
        const lines: string[] = [];
        for (const e of ents.slice(0, 200)) {
          if (e.isDirectory()) lines.push(`  <dir>  ${e.name}/`);
          else {
            let sz = 0;
            try { sz = fs.statSync(path.join(p, e.name)).size; } catch (err) { /* ignore */ }
            lines.push(`  ${String(sz).padStart(9)}  ${e.name}`);
          }
        }
        return { text: `ls ${p} (${ents.length} записей):\n${lines.join('\n')}` };
      }
      case 'sleep': {
        const sec = Math.min(300, Math.max(0, Number(action.sec) || 1));
        await new Promise((r) => setTimeout(r, sec * 1000));
        return { text: `sleep: ждал ${sec} c` };
      }
      case 'ask': {
        const q = String(action.text || 'Вопрос от ИИ:');
        if (!ui) return { text: 'ask: некуда задать вопрос (нет UI)' };
        const answer = await ui.ask(q);
        return { text: `ask: задан вопрос "${q}"; ответ пользователя: "${answer}"` };
      }
      case 'done':
        return { marker: 'done', text: String(action.summary || 'задача завершена') };
      default:
        return { text: `Неизвестный инструмент: "${tool}". Доступны: exec, read, write, edit, append, ls, sleep, ask, done.` };
    }
  } catch (e: any) {
    return { text: `${tool}: ОШИБКА — ${e.message || e}` };
  }
}

// ------------------------------------------------------------------ парсинг ответа ИИ
function tryParseLoose(s: string): any {
  const attempts = [s, s.replace(/,\s*([}\]])/g, '$1'), s.replace(/\/\/[^\n"']*/g, '').replace(/,\s*([}\]])/g, '$1')];
  for (const a of attempts) {
    try { return JSON.parse(a); } catch (e) { /* дальше */ }
  }
  return null;
}

function normalizeAgent(obj: any) {
  if (!obj || typeof obj !== 'object') return null;
  let actions = obj.actions;
  if (obj.tool && !actions) actions = [obj];
  if (!Array.isArray(actions)) actions = actions ? [actions] : [];
  actions = actions.filter((a: any) => a && typeof a === 'object');
  const say = typeof obj.say === 'string' ? obj.say : '';
  const final = obj.final === true || actions.some((a: any) => a.tool === 'done');
  if (!actions.length && !say) return null;
  return { say, actions, final };
}

function parseAgentResponse(text: string) {
  const re = /```[ \t]*([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  const blocks: Array<{ lang: string; body: string }> = [];
  let m;
  while ((m = re.exec(text)) !== null) blocks.push({ lang: (m[1] || '').toLowerCase(), body: m[2].trim() });
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.lang && !['agent', 'json', ''].includes(b.lang)) continue;
    const obj = normalizeAgent(tryParseLoose(b.body));
    if (obj) return obj;
  }
  const whole = normalizeAgent(tryParseLoose(text.trim()));
  if (whole) return whole;
  // запасной режим: если ``` потерялись при рендеринге чата, ищем agent-JSON прямо в тексте
  const loose = /\{[\s\S]{0,8000}?"actions"\s*:\s*\[[\s\S]{0,8000}?\][\s\S]{0,120}?"final"\s*:\s*(?:true|false)[\s\S]{0,80}?\}/g;
  let lm;
  while ((lm = loose.exec(text)) !== null) {
    const obj = normalizeAgent(tryParseLoose(lm[0]));
    if (obj) return obj;
  }
  return null;
}

// ------------------------------------------------------------------ агентный цикл
const PREAMBLE = `Ты подключён как движок агентной программы "webai-agent", запущенной на компьютере пользователя. Ты управляешь компьютером через инструменты. Правила ответа СТРОГИЕ:

1. Каждый твой ответ состоит из краткого текста для пользователя и ОДНОГО блока кода \`\`\`agent с JSON-объектом:
{
  "say": "кратко: что ты делаешь",
  "actions": [ ...список действий... ],
  "final": false
}

2. Доступные действия (actions):
{"tool":"exec","cmd":"<консольная команда>"}
{"tool":"read","path":"<путь к файлу>"}
{"tool":"write","path":"<путь>","content":"<полное новое содержимое файла>"}
{"tool":"edit","path":"<путь>","find":"<точный фрагмент, существующий в файле>","replace":"<новый текст>","all":false}
{"tool":"append","path":"<путь>","content":"<текст, добавляемый в конец файла>"}
{"tool":"ls","path":"<папка>"}
{"tool":"sleep","sec":5}
{"tool":"ask","text":"<вопрос пользователю>"}
{"tool":"done","summary":"<итоговый ответ пользователю>"}

3. Результаты выполнения действий придут тебе СЛЕДУЮЩИМ сообщением в виде "=== TOOL RESULTS ===". НИКОГДА не придумывай вывод команд — жди реальные результаты.

4. Максимум 4 действия в одном ответе. Если задача полностью решена — верни действие done и "final": true.

5. Если сообщение пользователя — обычный вопрос или переписка и трогать компьютер не нужно, ответь обычным текстом БЕЗ блока agent: это финальный ответ.`;

let cancelRequested = false;
let currentChild: any = null; // текущий исполняемый процесс (для kill из терминала)

// Убивает не только оболочку, но и дочерние процессы (npm/python/apt…).
// На POSIX спавним detached → получаем свою process group и бьём kill(-pid).
// Linux: "script -qec <cmd> /dev/null" даёт команде псевдо-tty, и sdkmanager/apt/pip/npm
// перестают буферизовать вывод блоками — он идёт построчно. Проверяем наличие script один раз.
const HAS_SCRIPT = (() => {
  if (process.platform !== 'linux') return false;
  const paths = (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':');
  for (const p of paths) {
    try { if (fs.existsSync(path.join(p, 'script'))) return true; } catch (e) { /* ignore */ }
  }
  return fs.existsSync('/usr/bin/script') || fs.existsSync('/bin/script');
})();

// Убираем "эхо прогресс-баров": X\rY\rZ\n → Z\n (последнее состояние строки).
// Без этого один тик sdkmanager = одна строка вида "[==  ] 30% ...".
function processCarriageReturns(s: string): string {
  const out: string[] = [];
  let line = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\r') {
      if (s[i + 1] === '\n') { line += '\n'; out.push(line); line = ''; i++; continue; }
      const nl = line.lastIndexOf('\n');
      line = nl >= 0 ? line.slice(0, nl + 1) : '';
    } else if (c === '\n') {
      line += '\n'; out.push(line); line = '';
    } else {
      line += c;
    }
  }
  return out.join('') + line;
}

function killCurrentTree(): boolean {
  const child = currentChild;
  if (!child || !child.pid || child.pid <= 1) return false;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (e) { try { child.kill('SIGKILL'); } catch (e2) { /* ignore */ } }
    }
    return true;
  } catch (e) { return false; }
}



// Один шаг агентного цикла с автоповтором при обрыве связи. Сервис-воркер
// Chrome может уснуть/перезапуститься посреди ожидания ответа — раньше задача
// просто умирала и требовался ручной «продолжай». Чат на сайте ИИ сохраняет
// контекст, поэтому повтор того же промта продолжает работу с места обрыва.



// ------------------------------------------------------------------ интерфейс вывода
// Один и тот же агентный цикл работает в консоли и в веб-интерфейсе.
interface UiBridge {
  step(n: number, max: number): void;
  say(text: string): void;
  progress(text: string | null): void;
  tool(label: string): void;
  toolResult(detail: string): void;
  final(text: string): void;
  warn(text: string): void;
  error(text: string): void;
  done(summary: string, steps: number): void;
  ask(text: string): Promise<string>;
  confirm(label: string): Promise<boolean>;
}



async function executeActions(actions: any[], ui: UiBridge): Promise<{ results: string[]; done: boolean; doneSummary: string; cancelled: boolean }> {
  const results: string[] = [];
  let done = false;
  let doneSummary = '';
  let cancelled = false;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (cancelRequested) { results.push(`[${i + 1}] отменено пользователем`); cancelled = true; break; }
    if (a.tool === 'done') {
      done = true;
      doneSummary = String(a.summary || 'задача завершена');
      results.push(`[${i + 1}] done`);
      continue;
    }
    const label = describeAction(a);
    // для ask не дублируем: bridgeUi.ask сам пишет одну понятную строку в лог
    if (a.tool !== 'ask') ui.tool(label);
    // Терминал: exec стримит свой вывод сам; остальные инструменты показываем
    // из общего цикла — команда → результат → завершено.
    const termShown = a.tool !== 'exec';
    if (termShown) sendToExt({ type: 'term-cmd', cmd: label });
    if (cfg.mode === 'confirm' && ['exec', 'write', 'edit', 'append'].includes(a.tool)) {
      const go = await ui.confirm(label);
      if (!go) {
        results.push(`[${i + 1}] ${label} → отклонено пользователем`);
        if (termShown) { sendToExt({ type: 'term-out', text: 'отклонено пользователем' }); sendToExt({ type: 'term-end', code: -1, killed: false }); }
        continue;
      }
    }
    const r = await runTool(a, ui);
    if (termShown) {
      let outText = String(r.text || '');
      // Для write/append дополнительно показываем САМО содержимое,
      // иначе в терминале видно только «записано N байт».
      if (a.tool === 'write' || a.tool === 'append') {
        const body = String(a.content ?? '');
        const lines = body.split('\n').length;
        const preview = truncate(body, 6000);
        outText += '\n── содержимое (' + lines + ' стр., ' + body.length + ' симв.) ──\n' + preview;
        if (body.length > 6000) outText += '\n…(показано не всё)';
      }
      outText = truncate(outText, 9000);
      sendToExt({ type: 'term-out', text: outText });
      const isErr = /ОШИБКА|ошибка|не найден|не удалось|пустая|пустой/i.test(String(r.text || ''));
      sendToExt({ type: 'term-end', code: isErr ? -1 : 0, killed: false });
    }
    if (a.tool === 'ask') {
      const ans = String(r.text || '').replace(/^ask: задан вопрос[\s\S]*?ответ пользователя: /, '');
      ui.toolResult('✔ ответ: ' + ans);
    } else if (a.tool === 'exec') {
      // в лог — только команда и код выхода; полный вывод стримится в терминал
      const first = String(r.text || '').split('\n')[0];
      ui.toolResult(first);
    } else {
      ui.toolResult(truncate(String(r.text).split('\n')[0], 160));
    }
    results.push(`[${i + 1}] ${r.text}`);
  }
  return { results, done, doneSummary, cancelled };
}

function describeAction(a: any) {
  switch (a.tool) {
    case 'exec': return `exec: ${String(a.cmd || a.command || '')}`;
    case 'read': return `read: ${a.path}`;
    case 'write': return `write: ${a.path} (${Buffer.byteLength(String(a.content ?? ''), 'utf8')} байт)`;
    case 'edit': return `edit: ${a.path}`;
    case 'append': return `append: ${a.path} (+${Buffer.byteLength(String(a.content ?? ''), 'utf8')} байт)`;
    case 'ls': return `ls: ${a.path || '.'}`;
    case 'sleep': return `sleep: ${a.sec} c`;
    case 'ask': return `ask: ${a.text}`;
    default: return JSON.stringify(a).slice(0, 120);
  }
}


// ------------------------------------------------------------------ журнал
// Всё происходящее пишется в webai-agent.log рядом с запуском
// (--log <путь> / /set logfile <путь>; --no-log отключает).
let logStream: fs.WriteStream | null = null;

function openLog() {
  if (opts.noLog) return;
  const p = path.resolve(cfg.logFile || 'webai-agent.log');
  try {
    // простая ротация: крупный лог прошлых сессий уезжает в .old
    try {
      if (fs.existsSync(p) && fs.statSync(p).size > 20 * 1024 * 1024) {
        fs.renameSync(p, p + '.old');
      }
    } catch (e) { /* ignore */ }
    logStream = fs.createWriteStream(p, { flags: 'a' });
    logStream.on('error', () => { logStream = null; });
  } catch (e) { logStream = null; }
}

function appLog(line: string) {
  if (!logStream) return;
  const clean = String(line).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
  try { logStream.write('[' + new Date().toISOString() + '] ' + clean + '\n'); } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------------ консоль
function logDim(s: string) { console.log(C.dim + s + C.reset); appLog(s); }
function warn(s: string) { console.log(C.yellow + S.warn + ' ' + s + C.reset); appLog('! ' + s); }
function err(s: string) { console.log(C.red + S.err + ' ' + s + C.reset); appLog('ОШИБКА: ' + s); }
function ok(s: string) { console.log(C.green + s + C.reset); appLog(s); }

// ------------------------------------------------------------------ запуск
function banner() {
  console.log('');
  console.log(C.bold + '  WebAI Agent Bridge — WS-сервер v' + VERSION + C.reset);
  // все адреса, на которых слушает сервер: localhost + каждый LAN IPv4
  const addrs: string[] = ['127.0.0.1'];
  try {
    const ni: any = os.networkInterfaces();
    for (const k of Object.keys(ni)) {
      for (const a of ni[k] || []) {
        if (a.family === 'IPv4' && !a.internal && !addrs.includes(a.address)) addrs.push(a.address);
      }
    }
  } catch (e) { /* ignore */ }
  for (const a of addrs) {
    const tag = a === '127.0.0.1' ? '  (этот ПК)' : '  (локальная сеть)';
    console.log('  ' + C.cyan + '  ws://' + a + ':' + cfg.port + C.dim + tag + C.reset);
  }
  console.log('  ' + C.dim + 'Общение — через браузерное расширение и чат ИИ (DeepSeek, ChatGPT, Google AI Mode).' + C.reset);
  console.log('  ' + C.dim + 'режим: ' + cfg.mode + ' | шагов: ' + (cfg.maxSteps > 0 ? cfg.maxSteps : 'без лимита') + ' | таймаут команды: ' + cfg.execTimeout + ' c' + C.reset);
  if (cfg.mode === 'auto') console.log('  ' + C.yellow + S.warn + ' режим auto: команды ИИ выполняются автоматически (--mode confirm — с подтверждением).' + C.reset);
  console.log('  ' + C.dim + 'Вставьте один из адресов выше в popup расширения (поле «Адрес клиента»).' + C.reset);
  console.log('  ' + C.dim + 'Ожидание подключения расширения…' + C.reset);
  console.log('');
}

async function main() {
  openLog();
  saveConfig(cfg);
  startServer();
  banner();
  appLog(`=== запуск v${VERSION} | ws:${cfg.port} | сайт: ${cfg.site} | папка: ${process.cwd()} ===`);

  // heartbeat: проверяем живость расширения
  setInterval(() => {
    if (extSock && Date.now() - lastMsgAt > 90000) {
      try { extSock.close(); } catch (e) { /* ignore */ }
    } else if (extSock) {
      sendToExt({ type: 'ping' });
    }
  }, 25000);

  // клиент — только WS-сервер; всё общение идёт через расширение и чат DeepSeek.
}

main();
