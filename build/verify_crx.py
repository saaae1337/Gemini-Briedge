#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка собранного .crx: разбор заголовка CRX3 и проверка RSA-подписи."""
import struct
import subprocess
import sys
import tempfile
import hashlib


def read_varint(buf, pos):
    shift = 0
    val = 0
    while True:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7


def parse_fields(buf):
    """[(field_num, payload_bytes)]"""
    out = []
    pos = 0
    while pos < len(buf):
        tag, pos = read_varint(buf, pos)
        ln, pos = read_varint(buf, pos)
        out.append((tag >> 3, buf[pos:pos + ln]))
        pos += ln
    return out


def main(path):
    data = open(path, 'rb').read()
    assert data[:4] == b'Cr24', 'bad magic'
    ver, hlen = struct.unpack('<II', data[4:12])
    assert ver == 3, 'bad version'
    header = data[12:12 + hlen]
    archive = data[12 + hlen:]

    proofs, shd = None, None
    for num, payload in parse_fields(header):
        if num == 2:
            proofs = payload
        elif num == 10000:
            shd = payload
    assert proofs is not None and shd is not None, 'header fields missing'

    pub = sig = None
    for num, payload in parse_fields(proofs):
        if num == 1:
            pub = payload
        elif num == 2:
            sig = payload
    assert pub and sig, 'proof fields missing'

    # подпись по спецификации
    signed = (b'CRX3 SignedData\x00' + struct.pack('<I', len(shd)) + shd + archive)

    with tempfile.NamedTemporaryFile(delete=False) as f:
        f.write(pub)
        pub_path = f.name
    with tempfile.NamedTemporaryFile(delete=False) as f:
        f.write(sig)
        sig_path = f.name
    with tempfile.NamedTemporaryFile(delete=False) as f:
        f.write(signed)
        signed_path = f.name

    r = subprocess.run(['openssl', 'dgst', '-sha256', '-verify', pub_path,
                        '-signature', sig_path, signed_path],
                       capture_output=True, text=True)
    crx_id = hashlib.sha256(pub).digest()[:16]
    id_ap = ''.join('abcdefghijklmnop'[b >> 4] + 'abcdefghijklmnop'[b & 0xF] for b in crx_id)
    print('zip size:', len(archive))
    print('zip magic:', archive[:2])
    print('crx_id (a-p):', id_ap)
    print('signature:', r.stdout.strip() or r.stderr.strip())
    assert r.returncode == 0, 'SIGNATURE INVALID'
    print('CRX3 OK')


if __name__ == '__main__':
    main(sys.argv[1])
