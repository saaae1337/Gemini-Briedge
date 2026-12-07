#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сверка пресета DeepSeek из content.js с реальным DOM-дампом пользователя."""
import re
import sys

DUMP = '/home/z/my-project/upload/Pasted Content_1794658809014.txt'
html = open(DUMP, encoding='utf-8', errors='ignore').read()

checks = {
    'ответ ИИ: ds-markdown ds-assistant-message-main-content':
        'ds-markdown ds-assistant-message-main-content' in html,
    'размышления: ds-think-content': 'ds-think-content' in html,
    'кнопка отправки: ds-button--primary': 'ds-button--primary' in html,
    'кнопка (неактивная): ds-button--disabled': 'ds-button--disabled' in html,
    'role="button" у кнопки отправки': 'role="button"' in html,
    'список сообщений: ds-virtual-list-visible-items': 'ds-virtual-list-visible-items' in html,
    'сообщения: ds-message': 'ds-message' in html,
    'textarea с placeholder "Сообщение для DeepSeek"':
        bool(re.search(r'<textarea[^>]*placeholder="Сообщение для DeepSeek"', html)),
    'textarea с name="search"':
        bool(re.search(r'<textarea[^>]*name="search"', html)),
}
ok = True
for name, passed in checks.items():
    print(('  OK  ' if passed else ' FAIL ') + name)
    ok = ok and passed

print('PRESET_CHECK_PASSED' if ok else 'PRESET_CHECK_FAILED')
sys.exit(0 if ok else 1)
