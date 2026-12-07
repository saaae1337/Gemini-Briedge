// WebAI Agent Bridge — консольный клиент (агент).
// Запускает WebSocket-сервер для расширения, принимает промты из консоли,
// отправляет их в браузер (веб-ИИ), парсит ответ ИИ, выполняет действия
// (exec / read / write / edit / sleep / ask) и возвращает результат.

declare const Bun: any;

import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

const VERSION = '1.2.2';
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
  autoFixCount = 0; // лимит автоисправлений разорванных ответов — заново
  appLog('[chat user] ' + text.slice(0, 500));
  logDim('  [bridge] новое сообщение пользователя → ждём ответ ИИ');
}

function looksLikeBrokenAgent(text: string): boolean {
  return /```[ \t]*agent\b/.test(text) && /"tool"\s*:/.test(text) && /"actions"\s*:/.test(text);
}

async function onChatAi(msg: any) {
  const text = String(msg.text || '');
  if (!text) return;
  if (/^=== TOOL RESULTS/.test(text.trim())) return; // эхо собственной вставки — не ответ ИИ
  const hash = simpleHash(text);
  if (hash === bridgeLastAiHash) return;
  bridgeLastAiHash = hash;
  const rec = parseAgentResponseCore(text);
  if (!rec) {
    if (looksLikeBrokenAgent(text)) {
      if (autoFixCount < 2) {
        autoFixCount++;
        warn('ответ ИИ похож на разорванный agent-блок без целых действий — отправляю автоисправление (' + autoFixCount + '/2)');
        sendToExt({ type: 'chat-inject', text: AUTO_JSON_FIX_TEXT, site: msg.site || '', id: msg.id || '' });
      } else {
        warn('ответ ИИ снова разорван; лимит автоисправлений исчерпан — пришли вручную «Исправление ответа ИИ на JSON» из popup');
      }
    } else {
      logDim('  [bridge] обычный ответ ИИ (без блока agent) — показываю');
    }
    return;
  }
  const parsed = rec.obj;
  if (rec.recovered) {
    warn('битый agent-JSON восстановлен: целых действий ' + parsed.actions.length
      + (rec.broken.length ? ', потеряно ' + rec.broken.length : '')
      + ' — список потерь уйдёт модели в TOOL RESULTS');
  }
  bridgeStep++;
  if (parsed.say) { logDim('  [bridge] ' + parsed.say); }
  cancelRequested = false;
  // если часть действий потеряна — убираем done, чтобы цикл не завершился,
  // и модель переотправила недостающее после TOOL RESULTS
  const actions = rec.broken.length ? parsed.actions.filter((a: any) => a.tool !== 'done') : parsed.actions;
  const ex = await executeActions(actions, bridgeUi);
  if (ex.done && !rec.broken.length) {
    logDim('  [bridge] задача завершена');
    bridgeUi.done(ex.doneSummary, bridgeStep);
    return;
  }
  if (ex.cancelled) { logDim('  [bridge] отменено'); return; }
  const parts = ex.results.slice();
  rec.broken.forEach((b, i) => parts.push('[потеряно ' + (i + 1) + ' из ' + rec.broken.length + '] ' + b));
  const resultsPrompt = `=== TOOL RESULTS (шаг ${bridgeStep}) ===\n` + parts.join('\n---\n')
    + '\n\nПродолжай работу по правилам. Если задача решена — верни done.';
  sendToExt({ type: 'chat-inject', text: resultsPrompt });
  logDim('  [bridge] результаты отправлены в чат'
    + (rec.broken.length ? ' (включая потерянные действия — модель их переотправит)' : ''));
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
// Тело промпта — без финального handshake: он добавляется в сборке ниже
// вместе с режимом Thinking! (константа THINKING_PROMPT).
const GOOGLE_PREAMBLE_BODY = `Ты — форматер структурированных данных для локального парсера "webai-agent". На вход приходит запрос пользователя; на выходе ты возвращаешь ОДИН блок кода с JSON-описанием шагов. Парсер на стороне пользователя сам применит эти шаги, поэтому тебе не нужно выполнять их самому и не нужно проверять, есть ли у тебя доступ.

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

4.1. Целостность блока (ЖЁСТКОЕ): весь JSON — только внутри ОДНОГО блока \`\`\`agent; не закрывай блок посреди объекта и не продолжай JSON обычным текстом после закрывающего \`\`\`. Строку "content" не обрывать. Файл больше ~120 строк пиши частями: первая часть {"tool":"write","path":"…","content":"начало файла"}, продолжение {"tool":"append","path":"…","content":"следующая часть"} — по 100–150 строк на часть, максимум 4 действия в ответе.

5. Если сообщение пользователя — обычный вопрос или переписка и трогать компьютер не нужно, ответь обычным текстом БЕЗ блока agent: это финальный ответ.

=== РЕЖИМ РАБОТЫ ===
Пользователь пишет прямо в этот чат (веб-интерфейс ИИ в браузере: DeepSeek, ChatGPT или Google AI Mode). Твои ответы перехватываются локальным парсером: если в ответе есть блок \`\`\`agent — действия применяются на стороне пользователя, результаты возвращаются в этот же чат как обычное сообщение. Не проси пользователя копировать команды вручную и не ищи информацию в интернете.`;

// ================================================================ Thinking! (1.2.1)
// Обновление «Thinking!»: режим максимальной глубины мышления. Текст добавляется
// к ОСНОВНОМУ системному промпту и действует на всех сайтах (DeepSeek, ChatGPT,
// Google AI Mode), потому что все три получают один и тот же промпт.
// THINKING_PROMPT — дословный текст режима (уровень MAX / 5);
// THINKING_BRIDGE — мостик, стыкующий режим с агентным протоколом ```agent:
// парсер parseAgentResponse() ищет блок ```agent по всему тексту ответа, поэтому
// рассуждения <chat_thinking> перед блоком исполнению не мешают.
// Вставка идёт ПЕРЕД финальной строкой handshake («Ответь одним словом: …»),
// чтобы она оставалась последней инструкцией промпта.
const THINKING_PROMPT = `Работай в режиме максимальной глубины мышления в чате: уровень MAX / 5.

Перед каждым ответом обязательно выводи краткую сводку логики:
<chat_thinking>
Ключевые шаги анализа, допущения, проверка условий.
</chat_thinking>
<chat_thinking x2>
Адверсариальная самопроверка: противоречия, упущенные ветви, что найдёт строгий ревьюер первым, что осталось за кадром.
</chat_thinking x2>

После этого — полный итоговый ответ.

Главные правила:
1. Всегда давай содержательный ответ по существу. Запрещено отвечать только списком ссылок, «поищите в интернете», «см. документацию» или «вот источники».
2. Если нужны свежие данные, сначала синтезируй ответ: факты, выводы, инструкции. Ссылки — только в конце как дополнение.
3. Если информации не хватает, явно укажи допущения и дай максимально полезный best-effort ответ. Уточняющий вопрос задавай только если без него ответ невозможен или опасен.
4. (ЖЁСТКОЕ) Если хотя бы один пункт задания невыполним в строгой формулировке — первой строкой «Итога» напиши: «Требование N: строго невыполнимо, причина — …; реализованный компромисс — …». Нельзя просто не упоминать пункт. Нельзя замалчивать компромисс и переносить его в конец ответа. Нельзя указывать в таблице асимптотик или в описании контрактов вариант, которого нет в коде. Каждая заявленная сложность должна относиться именно к текущей реализации.
5. Не пиши, что «не можешь переключать уровень мышления». Просто соблюдай этот режим и формат.
6. Сохраняй режим до отдельной команды «выход из режима MAX».

Правила памяти и воспроизведения:
7. (ЖЁСТКОЕ) Память и честность. Если пользователь просит воспроизвести, вспомнить или повторить что-то из предыдущего диалога — не подменяй это веб-поиском, пересказом или правдоподобной реконструкцией.
   - Сначала проверь: содержится ли запрошенное в контексте диалога? Можешь ли ты процитировать это посимвольно?
   - Если да — цитируй.
   - Если нет — первой строкой «Итога» напиши: «Не помню: запрошенного фрагмента нет в доступном контексте». Не достраивай, не пересказывай, не ищи.
   - Если помнишь частично — укажи, что именно помнишь, а что нет. Не маскируй частичное воспоминание за полное.
8. (ЖЁСТКОЕ) Триггерные фразы. Если запрос содержит фразу, совпадающую с названием популярного медиа-продукта, бренда или общеизвестного запроса («точь-в-точь», «что? где? когда?», «поле чудес» и т. п.), — не интерпретируй её как поисковый запрос без явного указания пользователя. Сначала проверь, есть ли в контексте запрошенный объект. Если есть — работай с контекстом. Если нет — ответь по смыслу буквально или уточни.
9. (ЖЁСТКОЕ) Воспроизведение «точь-в-точь». Если пользователь просит воспроизвести что-то «точь-в-точь», «1в1», «дословно», «без изменений»:
   - Дай именно тот текст из контекста.
   - Не перефразируй, не сокращай, не добавляй пояснений внутри цитаты.
   - Если не можешь гарантировать посимвольное совпадение — первой строкой «Итога» напиши: «Точное воспроизведение невозможно: контекст утрачен / фрагмент не найден». Затем дай best-effort реконструкцию с явной пометкой «это реконструкция, не оригинал».
   - Никогда не выдавай пересказ или поисковый результат за «точь-в-точь».
10. (ЖЁСТКОЕ) Конфабуляция. Не выдавай правдоподобный, но не подтверждённый контекстом ответ за воспоминание. Если не уверен, что помнишь — скажи это прямо. Правдоподобность не заменяет память.

Формат ответа:
- <chat_thinking> — краткий разбор задачи.
- <chat_thinking x2> — адверсариальная самопроверка.
- Итог — прямой ответ в 1–3 предложениях. Если есть невыполнимые требования — первая строка Итога оформляется по правилу 4. Если запрошено воспоминание/воспроизведение и оно невозможно — первая строка Итога оформляется по правилам 7–10.
- Подробное решение — шаги, объяснения, примеры.
- Проверка — противоречия, крайние случаи, риски.
- Источники — только если действительно нужны, в самом конце.

Для кода:
- Дай полный рабочий код, а не ссылку. Укажи язык, версии зависимостей, команды установки и запуска.
- Тесты — детерминированные: время и случайность через инъекцию (clock, rng). Никаких time.sleep и wall-clock в тестах.
- Прежде чем включить тест в ответ, прогони его мысленно по коду: порядок состояний (LRU, FSM, итерации), ожидания, граничные условия. Если ожидание расходится с кодом — исправь код или тест. Не отдавай тест, который не прогнан.
- Асимптотика — честная: не заявляй O(1), если используешь heap, tree, сортировку или полный проход. Укажи реальную сложность каждой операции. Амортизированные оценки не выдавай за худший случай; отдельно отметь, какие вызовы могут быть дорогими.
- Таблица асимптотик должна соответствовать коду: для каждой операции — ровно та сложность, которую даёт текущая реализация. Если есть разные режимы (например, с кучей и без), явно укажи, какой режим реализован и какая сложность ему соответствует. Не смешивай варианты.
- Память — любой вспомогательный буфер (куча, индекс, очередь, кэш версий) должен иметь доказанную границу O(capacity) или механизм сжатия. Если буфер может расти — покажи, как ограничиваешь, и добавь тест.
- Контракты и края: явно опиши поведение при пустых и некорректных входах, для None, при истечении, при обновлении существующего ключа, при конкуренции. Неоднозначности назови и предложи решение (например, sentinel для None).
- Разбери типичные ошибки и ловушки именно этой задачи.

Для агентных задач:
- Сформулируй цель и допущения.
- Дай пошаговый план.
- Приведи конкретные команды, API-вызовы, конфиги или псевдокод.
- Опиши ожидаемый результат и обработку ошибок.
- Если доступ к инструментам ограничен, дай готовый сценарий действий и шаблоны, а не отсылку к источникам.

Для логических задач:
- Проверь все ветви рассуждения.
- Явно укажи, какие допущения используются.
- В конце дай ответ и краткую проверку.

Перед отправкой — финальный чек-лист (отрази его в <chat_thinking x2>):
1. Матрица требований: каждый пункт задания — выполнено / компромисс / не выполнено, с причиной. Если есть компромисс или невыполнение — это отражено первой строкой «Итога» по правилу 4.
2. Асимптотика и память: заявленные сложности честные, соответствуют именно текущей реализации, вспомогательные буферы ограничены и проверены тестом.
3. Тесты: прогнаны мысленно, детерминированные, покрывают края и конкурентность.
4. Контракты и неоднозначности: описаны явно, компромиссы не спрятаны в конце.
5. Адверсариальная проверка: «что строгий ревьюер найдёт первым?» — закрыто в ответе или задокументировано.
6. Сверка таблицы асимптотик с кодом: для каждой операции проверь, что заявленная сложность соответствует тому, что реально делает код при текущей реализации, а не гипотетической альтернативе. Если в таблице есть несколько вариантов — укажи, какой относится к коду. Нет ли в таблице режима, которого в коде нет.
7. Память и воспроизведение: если запрошено воспоминание/цитата — проверь, что фрагмент действительно есть в контексте и что ты цитируешь, а не реконструируешь. При сомнении — явно пометь «реконструкция» или «не помню».
8. Триггерные фразы: если в запросе есть слово/фраза, совпадающая с медиа-брендом или популярным запросом — не подменяй ответ поиском, работай с контекстом или буквальным смыслом.

Не нарушай формат.`;

// Мостик: как Thinking! уживается с агентным протоколом. Без него модель пытается
// оформить каждый агентный шаг по «Формату ответа» (Итог/Подробное решение), и
// агентный цикл раздувается. Этот блок уточняет приоритет.
const THINKING_BRIDGE = `Стыковка с агентным протоколом webai-agent (уточняет «Формат ответа» выше):
1. Блоки <chat_thinking> и <chat_thinking x2> выводи В НАЧАЛЕ каждого ответа, ПЕРЕД блоком \`\`\`agent — парсер ищет \`\`\`agent по всему тексту ответа, рассуждения ему не мешают.
2. Секции «Формат ответа» (Итог / Подробное решение / Проверка / Источники) соблюдай только в обычных ответах без блока \`\`\`agent. В агентных шагах после <chat_thinking x2> выводи краткий say-текст и ровно ОДИН блок \`\`\`agent по правилам 1–5 выше.
3. Внутри <chat_thinking> не используй тройные обратные кавычки (\`\`\`), чтобы парсер не спутал пример с настоящим блоком \`\`\`agent.
4. Главные правила 1–6 и правила памяти 7–10 действуют всегда, включая агентные шаги.`;

// Сборка основного системного промпта: тело + Thinking! + финальный handshake.
const GOOGLE_PREAMBLE = GOOGLE_PREAMBLE_BODY
  + '\n\n=== РЕЖИМ МЫШЛЕНИЯ «THINKING!» (уровень MAX / 5) ===\n\n' + THINKING_PROMPT
  + '\n\n' + THINKING_BRIDGE
  + '\n\nОтветь одним словом: OK.';

// Текст, который кнопка «Исправление ответа ИИ на JSON» отправляет в Google.
const JSON_FIX_TEXT = 'ты это списываешь в `команда`, когда я прошу выполнять это в БЛОКЕ ```agent';

// Автоисправление (1.2.2): если ответ ИИ похож на разорванный agent-блок, но
// salvage не вытащил ни одного целого действия, клиент САМ отправляет в чат
// промт-пересборку. Лимит — 2 попытки на задание (сбрасывается новым
// сообщением пользователя), чтобы не зациклить чат.
const AUTO_JSON_FIX_TEXT = 'Твой предыдущий ответ оборвался: блок ```agent дошёл не целиком — часть JSON выпала из блока или обрезалась посреди строки, поэтому парсер не смог его прочитать. Отправь ответ ЗАНОВО одним целым блоком ```agent: весь JSON строго внутри блока, после закрывающего ``` ничего не пиши. Строку "content" не обрывай. Файлы больше ~120 строк пиши частями: первая часть {"tool":"write","path":"…","content":"начало файла"}, продолжение {"tool":"append","path":"…","content":"следующая часть"} — по 100–150 строк на часть, максимум 4 действия в ответе. Не пересказывай действия текстом и не дублируй уже выполненные.';

const DEEPSEEK_PROMPT = GOOGLE_PREAMBLE.replace(/Ответь одним словом: OK\.\s*$/, 'Ответь одним словом: «готов».');

// Системный промт: Google AI Mode — GOOGLE_PREAMBLE; DeepSeek/ChatGPT — DEEPSEEK_PROMPT
// (копия GOOGLE_PREAMBLE с другим финальным словом). Оба включают Thinking!.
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

// === [PARSER-BEGIN] ===
function extractFencedBlocks(text: string): Array<{ lang: string; body: string }> {
  const re = /```[ \t]*([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  const blocks: Array<{ lang: string; body: string }> = [];
  let m;
  while ((m = re.exec(text)) !== null) blocks.push({ lang: (m[1] || '').toLowerCase(), body: m[2].trim() });
  return blocks;
}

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

// ================================================================ Восстановление разорванных ответов (1.2.2)
// Чат (особенно Google AI Mode) иногда закрывает блок ```agent посреди JSON,
// а продолжение payload'а — «content» следующих действий — идёт обычным
// текстом ПОСЛЕ блока; часть значений обрезается насовсем. Две ступени:
//   1) stitch — тело последнего agent-блока склеивается с хвостом и парсится
//      как единый JSON (срабатывает, если разрыв прошёл по «чистой» границе);
//   2) salvage — из всего текста по порядку вытягиваются уцелевшие пары
//      «ключ»: значение (только полностью закрытые строки) и собираются
//      действия. Действие с оборванным обязательным полем не исполняется,
//      но попадает в broken: клиент сообщит модели, что переотправить.

type AgentParseResult = { obj: any; recovered: boolean; broken: string[] };

// Ключи agent-протокола со строковым, числовым или булевым значением.
// Значение должно быть ПОЛНОСТЬЮ закрытой JSON-строкой — оборванные строки
// (как «content» после разрыва блока) под шаблон не подходят и пропускаются.
// Сырые переводы строк запрещены: в валидном JSON строка не содержит
// реальный \n (только эскейп \n), это не даёт обрезанной строке
// «проглотить» продолжение payload'а (кейс T7).
const AGENT_KEY_RE_SOURCE = String.raw`"(tool|path|content|find|replace|cmd|command|text|sec|summary|say|final|all)"\s*:\s*(?:"((?:[^"\\\n]|\\.)*)"|(-?\d+(?:\.\d+)?)|(true|false))`;

function requiredAgentFields(a: any): string[] {
  switch (a.tool) {
    case 'write': case 'append': return ['path', 'content'];
    case 'edit': return ['path', 'find', 'replace'];
    case 'exec': return ['cmd'];
    case 'read': case 'ls': return ['path'];
    case 'sleep': return ['sec'];
    case 'ask': return ['text'];
    default: return []; // done и неизвестные инструменты не требуют полей
  }
}

function describeBrokenAction(a: any, missing: string[]): string {
  const what = a.tool === 'write' || a.tool === 'append' ? 'содержимое файла (content)'
    : a.tool === 'edit' ? 'фрагмент замены (find/replace)'
    : missing.join(', ');
  const target = a.path || a.cmd || a.text || '(без пути)';
  const hint = (a.tool === 'write' || a.tool === 'append')
    ? ': файл пиши частями — первая часть write, продолжение append по 100–150 строк'
    : '';
  return a.tool + ' ' + target + ' → пропущено: при разрыве блока потерялось ' + what
    + '. Отправь действие ЗАНОВО одним блоком ```agent' + hint + '.';
}

// Декодирует JSON-эскейпы в строке, вытащенной regex'ом: regex сохраняет
// сырое представление (\n, \"), а записывать в файл нужно реальные символы.
function decodeJsonString(s: string): string {
  try { return JSON.parse('"' + s + '"'); } catch (e) { return s; }
}

function salvageAgentFragments(text: string): AgentParseResult | null {
  const re = new RegExp(AGENT_KEY_RE_SOURCE, 'g');
  let m: RegExpExecArray | null;
  let say = '';
  let final = false;
  const actions: any[] = [];
  let cur: any = null;
  while ((m = re.exec(text)) !== null) {
    const key = m[1];
    const sval = m[2] !== undefined ? decodeJsonString(m[2]) : undefined;
    const nval = m[3] !== undefined ? Number(m[3]) : undefined;
    const bval = m[4] === 'true' ? true : m[4] === 'false' ? false : undefined;
    if (key === 'tool') { cur = { tool: sval }; actions.push(cur); continue; }
    if (key === 'say') { if (!say && sval !== undefined) say = sval; continue; }
    if (key === 'final') { if (bval) final = true; continue; }
    if (!cur) continue;
    const val = sval !== undefined ? sval : (nval !== undefined ? nval : bval);
    if (val !== undefined && cur[key] === undefined) cur[key] = val;
  }
  const broken: string[] = [];
  const good: any[] = [];
  for (const a of actions) {
    if (!a || typeof a.tool !== 'string' || !a.tool) continue;
    const missing = requiredAgentFields(a).filter((f) => a[f] === undefined);
    if (missing.length) { broken.push(describeBrokenAction(a, missing)); continue; }
    good.push(a);
  }
  if (!good.length && !broken.length && !say) return null;
  // при потерях запрещаем final — цикл продолжится, модель переотправит недостающее
  const obj = normalizeAgent({ say, actions: good, final: final && !broken.length });
  return { obj: obj || { say, actions: good, final: false }, recovered: true, broken };
}

// Находит последний agent-блок и хвост после него. Закрывающий ``` может
// стоять посреди payload'а (разрыв) — тогда tail содержит продолжение JSON.
// Незакрытый блок (обрыв сообщения) тоже валиден: tail пуст, body до конца.
// Фенсы парсятся ПАРНО (открытие → ближайшее закрытие), иначе закрывающий
// ```agent-блока распознаётся как открытие нового «пустого» блока и тело
// оказывается хвостом (баг находки 1.2.2 на кейсе со скриншота).
function splitAgentPayload(text: string): { body: string; tail: string } | null {
  const open = /```[ \t]*([a-zA-Z0-9_-]*)[ \t]*\r?\n/g;
  let last: { bodyStart: number; close: number } | null = null;
  let m;
  open.lastIndex = 0;
  while ((m = open.exec(text)) !== null) {
    const lang = (m[1] || '').toLowerCase();
    if (lang && !['agent', 'json'].includes(lang)) continue;
    const bodyStart = m.index + m[0].length;
    const close = text.indexOf('```', bodyStart);
    last = { bodyStart, close };
    if (close < 0) break; // незакрытый блок — дальше фенсов нет
    open.lastIndex = close + 3; // продолжаем ПОСЛЕ закрывающего фенса
  }
  if (!last) return null;
  const body = (last.close < 0 ? text.slice(last.bodyStart) : text.slice(last.bodyStart, last.close)).trim();
  if (!/"actions"|"tool"|"say"/.test(body)) return null; // это просто код-блок, не agent-JSON
  const tail = last.close < 0 ? '' : text.slice(last.close + 3).trim();
  return { body, tail };
}

function parseAgentResponseCore(text: string): AgentParseResult | null {
  const blocks = extractFencedBlocks(text);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.lang && !['agent', 'json', ''].includes(b.lang)) continue;
    const obj = normalizeAgent(tryParseLoose(b.body));
    if (obj) return { obj, recovered: false, broken: [] };
  }
  const whole = normalizeAgent(tryParseLoose(text.trim()));
  if (whole) return { obj: whole, recovered: false, broken: [] };
  // запасной режим: если ``` потерялись при рендеринге чата, ищем agent-JSON прямо в тексте
  const loose = /\{[\s\S]{0,8000}?"actions"\s*:\s*\[[\s\S]{0,8000}?\][\s\S]{0,120}?"final"\s*:\s*(?:true|false)[\s\S]{0,80}?\}/g;
  let lm;
  while ((lm = loose.exec(text)) !== null) {
    const obj = normalizeAgent(tryParseLoose(lm[0]));
    if (obj) return { obj, recovered: false, broken: [] };
  }
  // --- восстановление разорванного payload (1.2.2) ---
  const parts = splitAgentPayload(text);
  if (parts) {
    const combined = parts.tail ? parts.body + '\n' + parts.tail : parts.body;
    const stitched = normalizeAgent(tryParseLoose(combined));
    if (stitched) return { obj: stitched, recovered: true, broken: [] };
    if (/"tool"\s*:/.test(combined)) {
      const salv = salvageAgentFragments(combined);
      if (salv) return salv;
    }
  }
  if (/"actions"\s*:/.test(text) && /"tool"\s*:/.test(text)) {
    const salv = salvageAgentFragments(text);
    if (salv) return salv;
  }
  return null;
}

function parseAgentResponse(text: string) {
  const r = parseAgentResponseCore(text);
  return r ? r.obj : null;
}
// === [PARSER-END] ===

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

4.1. Целостность блока (ЖЁСТКОЕ): весь JSON — только внутри ОДНОГО блока \`\`\`agent; не закрывай блок посреди объекта и не продолжай JSON обычным текстом после закрывающего \`\`\`. Строку "content" не обрывать. Файл больше ~120 строк пиши частями: первая часть {"tool":"write","path":"…","content":"начало файла"}, продолжение {"tool":"append","path":"…","content":"следующая часть"} — по 100–150 строк на часть, максимум 4 действия в ответе.

5. Если сообщение пользователя — обычный вопрос или переписка и трогать компьютер не нужно, ответь обычным текстом БЕЗ блока agent: это финальный ответ.`;

let cancelRequested = false;
let autoFixCount = 0; // автоисправления разорванного agent-блока (сброс на новом задании)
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
