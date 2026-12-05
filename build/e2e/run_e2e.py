#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Браузерный E2E: mock-ИИ страница + реальное расширение (Chromium) + клиент-бинарник.

Сценарии:
  A) агентный цикл: задача → ввод/отправка на странице → exec → TOOL RESULTS → done.
  B) многострочный промт с python-отступами → обычный ответ ИИ с кодом →
     проверка, что отступы сохранены и при вводе, и при чтении, и что вкладка
     не «замерзала» во время потоковой печати ответа (heartbeat-контроль в mock).
"""
import http.server
import json
import os
import signal
import socketserver
import subprocess
import sys
import threading
import time
import functools
import urllib.request

E2E = '/home/z/my-project/download/deep_ext/build/e2e'
BIN = '/home/z/my-project/download/deep_ext/bin/webai-agent'
WORK = '/tmp/e2e_work'
PORT_HTTP = 9917
PORT_EVAL = 9919

os.makedirs(WORK, exist_ok=True)

handler = functools.partial(http.server.SimpleHTTPRequestHandler,
                            directory=os.path.join(E2E, 'mock_site'))
socketserver.ThreadingTCPServer.allow_reuse_address = True
httpd = socketserver.ThreadingTCPServer(('127.0.0.1', PORT_HTTP), handler)
threading.Thread(target=httpd.serve_forever, daemon=True).start()
print('HTTP MOCK READY on http://127.0.0.1:%d' % PORT_HTTP, flush=True)


def post_eval(expr):
    req = urllib.request.Request(
        f'http://127.0.0.1:{PORT_EVAL}/eval',
        data=json.dumps({'expr': expr}).encode('utf-8'),
        headers={'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode('utf-8'))


# виртуальный дисплей (xvfb-run недоступен: нет xauth)
xvfb = subprocess.Popen(['Xvfb', ':99', '-screen', '0', '1280x900x24'],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        start_new_session=True)
time.sleep(1.5)

env = dict(os.environ, DISPLAY=':99')
browser = subprocess.Popen(
    ['node', 'browser_keep.mjs'],
    cwd=E2E, stdout=open(f'{WORK}/browser.log', 'wb'), stderr=subprocess.STDOUT,
    start_new_session=True, env=env)

ready = False
deadline = time.time() + 60
while time.time() < deadline:
    try:
        if 'BROWSER_READY' in open(f'{WORK}/browser.log').read():
            ready = True
            break
    except FileNotFoundError:
        pass
    time.sleep(0.5)

if not ready:
    print('BROWSER_FAILED')
    try:
        print(open(f'{WORK}/browser.log').read())
    except Exception:
        pass
    os.killpg(os.getpgid(browser.pid), signal.SIGKILL)
    sys.exit(1)

print('BROWSER_READY', flush=True)

checks = []


def run_client(name, args, timeout):
    cli = subprocess.Popen([BIN, '--site', f'http://127.0.0.1:{PORT_HTTP}', *args],
                           cwd=WORK, stdout=open(f'{WORK}/{name}.log', 'wb'),
                           stderr=subprocess.STDOUT)
    code = -1
    try:
        code = cli.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        cli.kill()
    out = open(f'{WORK}/{name}.log').read()
    print(f'=== CLIENT LOG ({name}, exit={code}) ===')
    print(out)
    return code, out


# --- сценарий A: агентный цикл с exec -------------------------------------
code_a, out_a = run_client('taskA',
                           ['--task', 'Выполни команду echo browser-e2e-ok и сообщи итог'], 240)
checks.append(('A: exit=0', code_a == 0))
checks.append(('A: итоговый ответ получен', 'BROWSER-E2E-OK' in out_a and 'ЗАДАЧА ВЫПОЛНЕНА' in out_a))

time.sleep(1)
try:
    gaps_a = post_eval('window.__heartbeatGaps')
    checks.append(('A: вкладка не замерзала (heartbeat)', gaps_a.get('ok') and gaps_a.get('value') == []))
except Exception as e:
    checks.append(('A: вкладка не замерзала (heartbeat)', False))
    print('eval error:', e)

# --- сценарий B: многострочный python-промт + ответ с кодом ----------------
multiline_task = ('MARK:PLAIN\nПроверка отступов. Напиши функцию удвоения на python:\n'
                  'def f(x):\n    total = x * 2\n    return total')
code_b, out_b = run_client('taskB', ['--task', multiline_task], 240)
checks.append(('B: exit=0', code_b == 0))
# отступы сохранились при ЧТЕНИИ ответа ИИ
checks.append(('B: отступы в ответе сохранены',
               '    total = x * 2' in out_b and '    return total' in out_b))
checks.append(('B: переносы строк сохранены',
               'def f(x):' in out_b and out_b.find('def f(x):') < out_b.find('    return total')))

time.sleep(1)
try:
    recv = post_eval('window.__receivedPrompt')
    gaps_b = post_eval('window.__heartbeatGaps')
    val = recv.get('value') or ''
    checks.append(('B: отступы в промте сохранены (поле ввода)', '\n    total = x * 2' in val and '\n    return total' in val))
    checks.append(('B: вкладка не замерзала (heartbeat, суммарно)', gaps_b.get('ok') and gaps_b.get('value') == []))
except Exception as e:
    checks.append(('B: отступы в промте сохранены (поле ввода)', False))
    checks.append(('B: вкладка не замерзала (heartbeat, суммарно)', False))
    print('eval error:', e)

time.sleep(1)
for proc in (browser, xvfb):
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except Exception:
        pass

print()
ok = True
for name, passed in checks:
    print(('PASS ' if passed else 'FAIL ') + name)
    ok = ok and passed
print('BROWSER_E2E_PASSED' if ok else 'BROWSER_E2E_FAILED')
sys.exit(0 if ok else 1)
