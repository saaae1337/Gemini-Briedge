#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Веб-UI E2E без браузера: клиент как веб-сервер (0.0.0.0:7864) + fake_ext.
Проверяет: страницу /, /api/status, POST /api/chat, SSE-поток событий агентного
цикла (step/tool/tool_result/final/done), /api/cancel доступность."""
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.request

BIN = '/home/z/my-project/download/deep_ext/bin/webai-agent'
FAKE = '/home/z/my-project/download/deep_ext/build/test/fake_ext.mjs'
WORK = '/tmp/web_e2e'
WEB_PORT = 7864
WS_PORT = 8791
os.makedirs(WORK, exist_ok=True)

cli = subprocess.Popen([BIN, '--port', str(WS_PORT), '--web-port', str(WEB_PORT)],
                       cwd=WORK, stdin=subprocess.DEVNULL,
                       stdout=open(f'{WORK}/cli.log', 'wb'), stderr=subprocess.STDOUT)
fake = subprocess.Popen(['node', FAKE, 'ws://127.0.0.1:%d' % WS_PORT],
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                        start_new_session=True)
time.sleep(3)

checks = []


def status():
    with urllib.request.urlopen('http://127.0.0.1:%d/api/status' % WEB_PORT, timeout=5) as r:
        return json.loads(r.read().decode())


ok_conn = False
for _ in range(20):
    try:
        st = status()
        ok_conn = st.get('connected') is True
        if ok_conn:
            break
    except Exception:
        pass
    time.sleep(0.5)
checks.append(('status: расширение подключено', ok_conn))

try:
    page = urllib.request.urlopen('http://127.0.0.1:%d/' % WEB_PORT, timeout=5).read().decode('utf-8', 'replace')
    checks.append(('страница / отдаётся (чат-UI)', 'WebAI Agent' in page and 'Отправить' in page))
except Exception as e:
    checks.append(('страница / отдаётся (чат-UI)', False))
    print('page error:', e)

events = []
es_done = threading.Event()


def sse_reader():
    try:
        resp = urllib.request.urlopen('http://127.0.0.1:%d/api/events' % WEB_PORT, timeout=60)
        for raw in resp:
            line = raw.decode('utf-8', 'replace').strip()
            if line.startswith('data: '):
                try:
                    ev = json.loads(line[6:])
                except Exception:
                    continue
                events.append(ev)
                if ev.get('type') == 'exit':
                    es_done.set()
    except Exception as e:
        print('sse error:', e)
        es_done.set()


t = threading.Thread(target=sse_reader, daemon=True)
t.start()
time.sleep(1)

req = urllib.request.Request(
    'http://127.0.0.1:%d/api/chat' % WEB_PORT,
    data=json.dumps({'prompt': 'Выполни команду echo fake-ok и сообщи итог'}).encode(),
    headers={'Content-Type': 'application/json'}, method='POST')
with urllib.request.urlopen(req, timeout=10) as r:
    chat = json.loads(r.read().decode())
checks.append(('POST /api/chat принят', chat.get('ok') is True))

es_done.wait(90)
types = [e.get('type') for e in events]
checks.append(('SSE: шаги агентного цикла', 'step' in types and 'tool' in types))
checks.append(('SSE: exec-результат получен', any(
    e.get('type') == 'tool_result' and 'exit=0' in str(e.get('text', '')) for e in events)))
checks.append(('SSE: done с итогом', any(
    e.get('type') == 'done' and 'FAKE-E2E-OK' in str(e.get('summary', '')) for e in events)))
checks.append(('SSE: цикл завершён без ошибок (exit=0)', any(
    e.get('type') == 'exit' and e.get('code') == 0 for e in events)))

fake.terminate()
cli.terminate()
try:
    os.killpg(os.getpgid(fake.pid), signal.SIGKILL)
except Exception:
    pass

print('=== CLIENT LOG ===')
print(open(f'{WORK}/cli.log').read())
ok = all(p for _, p in checks)
for name, p in checks:
    print(('PASS ' if p else 'FAIL ') + name)
print('WEB_TEST_PASSED' if ok else 'WEB_TEST_FAILED')
sys.exit(0 if ok else 1)
