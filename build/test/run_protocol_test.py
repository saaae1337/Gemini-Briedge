#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Тест протокола: клиент (собранный бинарник) + фейковое расширение.
Запускает оба процесса, ждёт завершения клиента, печатает логи и вердикт."""
import os
import subprocess
import sys
import time

BIN = '/home/z/my-project/download/deep_ext/bin/webai-agent'
FAKE = '/home/z/my-project/download/deep_ext/build/test/fake_ext.mjs'
WORK = '/tmp/proto_test'
PORT = 8793  # свежий порт

os.makedirs(WORK, exist_ok=True)
os.chdir(WORK)

server = subprocess.Popen(
    [BIN, '--port', str(PORT), '--task', 'Выполни команду echo fake-ok и сообщи итог'],
    stdout=open(f'{WORK}/out.log', 'wb'), stderr=subprocess.STDOUT, cwd=WORK)
fake = subprocess.Popen(
    ['node', FAKE, f'ws://127.0.0.1:{PORT}'],
    stdout=open(f'{WORK}/fake.log', 'wb'), stderr=subprocess.STDOUT, cwd=WORK)

code = 1
try:
    code = server.wait(timeout=100)
except subprocess.TimeoutExpired:
    server.kill()
    code = -1

time.sleep(0.5)
fake.terminate()

out = open(f'{WORK}/out.log').read()
flog = open(f'{WORK}/fake.log').read()
print('CLIENT_EXIT:', code)
print('=== CLIENT LOG ===')
print(out)
print('=== FAKE EXT LOG ===')
print(flog)
passed = ('FAKE-E2E-OK' in out) and ('ЗАДАЧА ВЫПОЛНЕНА' in out) and code == 0
print('PROTOCOL_TEST_PASSED' if passed else 'PROTOCOL_TEST_FAILED')
sys.exit(0 if passed else 1)
