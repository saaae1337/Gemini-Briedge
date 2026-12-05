#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Упаковка CRX3 (формат Chromium) + zip архива распакованного расширения.

Формат CRX3 проверен по исходникам Chromium (components/crx_file/crx3.proto):
  "Cr24" + u32le(3) + u32le(len(header)) + header + zip
  header (CrxFileHeader):
    field 2 (sha256_with_rsa) = AsymmetricKeyProof{ public_key=1 (X.509 SPKI DER),
                                                     signature=2 }
    field 10000 (signed_header_data) = сериализованный SignedData{crx_id=1, 16 байт}
  crx_id = SHA-256(public_key)[:16]
  подпись RSA-SHA256 по: b"CRX3 SignedData\\x00" + u32le(len(signed_header_data))
                         + signed_header_data + zip_архив
"""
import argparse
import hashlib
import os
import struct
import subprocess
import sys
import tempfile
import zipfile


def varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def field_bytes(field_num: int, payload: bytes) -> bytes:
    return varint((field_num << 3) | 2) + varint(len(payload)) + payload


def openssl(args, input_bytes=None):
    r = subprocess.run(["openssl"] + args, input=input_bytes,
                       capture_output=True, check=True)
    return r.stdout


def ensure_key(key_path: str) -> None:
    if os.path.exists(key_path):
        return
    openssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048",
             "-out", key_path])
    print(f"[crx] создан ключ подписи: {key_path}")


def spki_der(key_path: str) -> bytes:
    return openssl(["pkey", "-in", key_path, "-pubout", "-outform", "DER"])


def sign_rsa_sha256(key_path: str, data: bytes) -> bytes:
    return openssl(["dgst", "-sha256", "-sign", key_path], input_bytes=data)


def zip_directory(src_dir: str) -> bytes:
    buf = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    buf.close()
    with zipfile.ZipFile(buf.name, "w", zipfile.ZIP_DEFLATED) as z:
        for root, _dirs, files in os.walk(src_dir):
            for f in sorted(files):
                full = os.path.join(root, f)
                rel = os.path.relpath(full, src_dir)
                z.write(full, rel.replace(os.sep, "/"))
    with open(buf.name, "rb") as fh:
        data = fh.read()
    os.unlink(buf.name)
    return data


def pack_crx(src_dir: str, out_crx: str, key_path: str, out_zip: str = None) -> None:
    ensure_key(key_path)
    pub_der = spki_der(key_path)
    crx_id = hashlib.sha256(pub_der).digest()[:16]

    zip_bytes = zip_directory(src_dir)

    # SignedData { crx_id: bytes } — field 1
    signed_header_data = field_bytes(1, crx_id)

    # подпись: "CRX3 SignedData\x00" + u32le(len(shd)) + shd + zip
    signed = (b"CRX3 SignedData\x00"
              + struct.pack("<I", len(signed_header_data))
              + signed_header_data
              + zip_bytes)
    signature = sign_rsa_sha256(key_path, signed)

    proof = field_bytes(1, pub_der) + field_bytes(2, signature)  # AsymmetricKeyProof
    header = field_bytes(2, proof) + field_bytes(10000, signed_header_data)

    with open(out_crx, "wb") as fh:
        fh.write(b"Cr24" + struct.pack("<I", 3) + struct.pack("<I", len(header)))
        fh.write(header)
        fh.write(zip_bytes)

    id_hex = crx_id.hex()
    id_ap = "".join("abcdefghijklmnop"[b >> 4] + "abcdefghijklmnop"[b & 0xF] for b in crx_id)
    print(f"[crx] {out_crx}: {os.path.getsize(out_crx)} байт")
    print(f"[crx] id расширения: {id_ap}")
    print(f"[crx] id (hex sha256[:16]): {id_hex}")
    if out_zip:
        with open(out_zip, "wb") as fh:
            fh.write(zip_bytes)
        print(f"[zip] {out_zip}: {os.path.getsize(out_zip)} байт")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src", help="каталог распакованного расширения")
    ap.add_argument("out", help="выходной .crx")
    ap.add_argument("--key", required=True, help="PEM-ключ (создаётся при отсутствии)")
    ap.add_argument("--zip", help="также сохранить zip (для «Load unpacked»)")
    a = ap.parse_args()
    pack_crx(a.src, a.out, a.key, a.zip)


if __name__ == "__main__":
    main()
