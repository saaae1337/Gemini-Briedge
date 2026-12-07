#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""E2E popup «Проверить связь»: клиент (сервер) + браузер + клик в popup."""
import os
import signal
import subprocess
import sys
import time

E2E = '/home/z/my-project/download/deep_ext/build/e2e'
BIN = '/home/z/my-project/download/deep_ext/bin/webai-agent'
WORK = '/tmp/popup_e2e'
os.makedirs(WORK, exist_ok=True)

xvfb = subprocess.Popen(['Xvfb', ':98', '-screen', '0', '1280x900x24'],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        start_new_session=True)
time.sleep(1.5)

cli = subprocess.Popen([BIN, '--port', '8765'], cwd=WORK,
                       stdin=subprocess.DEVNULL,
                       stdout=open(f'{WORK}/cli.log', 'wb'), stderr=subprocess.STDOUT)
time.sleep(2)

env = dict(os.environ, DISPLAY=':98')
test = subprocess.Popen(['node', 'popup_test.mjs'], cwd=E2E, env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                        start_new_session=True)
try:
    out, _ = test.communicate(timeout=90)
except subprocess.TimeoutExpired:
    os.killpg(os.getpgid(test.pid), signal.SIGKILL)
    out = b'TIMEOUT'
out = out.decode('utf-8', 'replace')

cli.terminate()
try:
    os.killpg(os.getpgid(xvfb.pid), signal.SIGKILL)
except Exception:
    pass

print(out)
print('=== CLIENT LOG ===')
print(open(f'{WORK}/cli.log').read())
ok = 'POPUP_E2E_PASSED' in out
print('POPUP_TEST_PASSED' if ok else 'POPUP_TEST_FAILED')
sys.exit(0 if ok else 1)
