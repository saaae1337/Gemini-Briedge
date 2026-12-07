#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Генерация иконок расширения (16/48/128): тёмный скруглённый квадрат + бирюзовый «чип»."""
import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "src", "extension", "icons")
os.makedirs(OUT, exist_ok=True)

FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
]


def pick_font(size):
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def make(size: int, path: str):
    s = size * 4  # рисуем в 4x и уменьшаем
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    r = s // 5
    # фон
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=r, fill=(15, 23, 42, 255))
    # градиентная полоска-чип
    for i, col in enumerate((14, 165, 233)):
        pass
    d.rounded_rectangle([s // 5, s // 5, s - s // 5, s - s // 5],
                        radius=r // 2, outline=(56, 189, 248, 255), width=max(2, s // 16))
    if size >= 48:
        f = pick_font(int(s * 0.42))
        bbox = d.textbbox((0, 0), "AI", font=f)
        w, h = bbox[2] - bbox[0], bbox[3] - bbox[1]
        d.text(((s - w) / 2 - bbox[0], (s - h) / 2 - bbox[1]), "AI",
               font=f, fill=(125, 211, 252, 255))
    else:
        # для 16px — просто точка в центре
        d.ellipse([s // 2 - s // 8, s // 2 - s // 8, s // 2 + s // 8, s // 2 + s // 8],
                  fill=(56, 189, 248, 255))
    img = img.resize((size, size), Image.LANCZOS)
    img.save(path)
    print(f"[icon] {path} ({size}x{size})")


for size, name in [(16, "icon16.png"), (48, "icon48.png"), (128, "icon128.png")]:
    make(size, os.path.join(OUT, name))
