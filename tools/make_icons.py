#!/usr/bin/env python3
# Copyright 2026 Christian Loitsch
# SPDX-License-Identifier: Apache-2.0
"""Generates the PWA's PNG icons (stdlib only). Run: python3 tools/make_icons.py

The design is a white tape strip with a small QR-like block and text bars on a blue
background. Shapes are given in a 0..1 coordinate space and supersampled for smooth
edges."""

import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "static", "icons")
BLUE = (2, 132, 199)
WHITE = (255, 255, 255)
INK = (17, 24, 39)


def rounded_rect(x0, y0, x1, y1, r):
    def inside(x, y):
        if not (x0 <= x <= x1 and y0 <= y <= y1):
            return False
        cx = min(max(x, x0 + r), x1 - r)
        cy = min(max(y, y0 + r), y1 - r)
        return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
    return inside


def shapes(scale, corner):
    """List of (test, colour), drawn in order. scale shrinks the motif (maskable)."""
    def s(v, centre=0.5):
        return centre + (v - centre) * scale

    out = []
    if corner:
        out.append((rounded_rect(0, 0, 1, 1, 0.22), BLUE))
    else:
        out.append((lambda x, y: True, BLUE))
    out.append((rounded_rect(s(0.12), s(0.34), s(0.88), s(0.66), 0.035 * scale), WHITE))
    # QR-like block: 5x5 modules
    pattern = ["11101", "10111", "11010", "00111", "11101"]
    m = 0.044 * scale
    qx, qy = s(0.18), s(0.39)
    for r, row in enumerate(pattern):
        for c, bit in enumerate(row):
            if bit == "1":
                x0, y0 = qx + c * m, qy + r * m
                out.append((rounded_rect(x0, y0, x0 + m, y0 + m, 0), INK))
    # text bars
    out.append((rounded_rect(s(0.46), s(0.42), s(0.80), s(0.48), 0.03 * scale), INK))
    out.append((rounded_rect(s(0.46), s(0.53), s(0.70), s(0.58), 0.025 * scale), INK))
    return out


def render(size, scale=1.0, corner=True, ss=4):
    layers = shapes(scale, corner)
    rows = []
    for py in range(size):
        row = bytearray([0])  # filter type 0
        for px in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    y = (py + (sy + 0.5) / ss) / size
                    colour = None
                    for test, c in layers:
                        if test(x, y):
                            colour = c
                    if colour:
                        acc[0] += colour[0]
                        acc[1] += colour[1]
                        acc[2] += colour[2]
                        acc[3] += 255
            n = ss * ss
            alpha = acc[3] // n
            if alpha:
                k = acc[3] / 255
                row += bytes([round(acc[0] / k), round(acc[1] / k), round(acc[2] / k), alpha])
            else:
                row += b"\0\0\0\0"
        rows.append(bytes(row))
    return png(size, size, b"".join(rows))


def png(w, h, raw):
    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def main():
    os.makedirs(OUT, exist_ok=True)
    targets = {
        "icon-192.png": dict(size=192),
        "icon-512.png": dict(size=512, ss=2),
        "icon-maskable-512.png": dict(size=512, scale=0.78, corner=False, ss=2),
        "apple-touch-icon.png": dict(size=180, corner=False),
    }
    for name, kwargs in targets.items():
        with open(os.path.join(OUT, name), "wb") as handle:
            handle.write(render(**kwargs))
        print("wrote", name)


if __name__ == "__main__":
    main()
