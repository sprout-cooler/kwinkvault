#!/usr/bin/env python3
"""
生成 KwinkVault 的图标（应用包 ICON / 入口图标 / 浏览器插件图标）。

纯标准库实现（zlib + struct 手写 PNG 编码器 + 4x 超采样光栅化），
不依赖 Pillow，任何 Python 3 环境都能跑。

用法:
    python3 tools/make_icons.py
"""

import math
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# ---------- PNG 编码 ----------


def _chunk(tag: bytes, data: bytes) -> bytes:
    body = tag + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def write_png(path: str, w: int, h: int, rows):
    """rows: 每行为长度 w*4 的 bytes/bytearray（RGBA，非预乘）"""
    raw = b"".join(b"\x00" + bytes(r) for r in rows)
    png = b"\x89PNG\r\n\x1a\n"
    png += _chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
    png += _chunk(b"IDAT", zlib.compress(raw, 9))
    png += _chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)


# ---------- 形状（归一化坐标 0..1，y 向下） ----------


def sdf_round_rect(x, y, x0, y0, x1, y1, r):
    cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    dx = abs(x - cx) - (x1 - x0) / 2.0 + r
    dy = abs(y - cy) - (y1 - y0) / 2.0 + r
    return math.hypot(max(dx, 0.0), max(dy, 0.0)) + min(max(dx, dy), 0.0) - r


def sdf_ring_arc(x, y, cx, cy, r_out, r_in, half_angle_deg):
    """圆环弧：从正上方起，左右各张开 half_angle_deg。"""
    vx, vy = x - cx, cy - y  # vy 向上为正
    d = math.hypot(vx, vy)
    if d < 1e-9:
        return -r_in
    phi = math.degrees(math.atan2(vx, vy))  # 0=正上，+90=右
    if abs(phi) > half_angle_deg:
        return 1.0
    return max(r_in - d, d - r_out)


def sdf_circle(x, y, cx, cy, r):
    return math.hypot(x - cx, y - cy) - r


def cover(d):
    """有符号距离 -> 覆盖率（约 1px 抗锯齿过渡）"""
    return max(0.0, min(1.0, 0.5 - d))


# ---------- 渲染 ----------

BG_TOP = (0x4F, 0x9B, 0xF8)
BG_BOTTOM = (0x14, 0x35, 0x8C)
LOCK = (0xFF, 0xFF, 0xFF)
SS = 4  # 超采样倍数


def render(size: int):
    rows = []
    inv = 1.0 / (size * SS)
    for py in range(size):
        row = bytearray(size * 4)
        for px in range(size):
            acc = [0.0, 0.0, 0.0, 0.0]
            for sy in range(SS):
                for sx in range(SS):
                    nx = (px * SS + sx + 0.5) * inv
                    ny = (py * SS + sy + 0.5) * inv

                    # 背板：圆角方形
                    a_bg = cover(sdf_round_rect(nx, ny, 0.0, 0.0, 1.0, 1.0, 0.24) * size)
                    t = ny
                    br = BG_TOP[0] + (BG_BOTTOM[0] - BG_TOP[0]) * t
                    bg = BG_TOP[1] + (BG_BOTTOM[1] - BG_TOP[1]) * t
                    bb = BG_TOP[2] + (BG_BOTTOM[2] - BG_TOP[2]) * t

                    # 锁体 + 锁梁（白色）
                    d_body = sdf_round_rect(nx, ny, 0.285, 0.455, 0.715, 0.775, 0.055)
                    d_shackle = sdf_ring_arc(nx, ny, 0.5, 0.395, 0.150, 0.082, 118.0)
                    a_lock = cover(min(d_body, d_shackle) * size)

                    # 钥匙孔（挖掉白色，露出背板色）
                    d_hole = min(
                        sdf_circle(nx, ny, 0.5, 0.585, 0.0385),
                        sdf_round_rect(nx, ny, 0.4885, 0.585, 0.5115, 0.690, 0.0115),
                    )
                    a_hole = cover(d_hole * size)
                    a_lock = max(0.0, a_lock - a_hole)

                    r = bb * 0 + (br * (1 - a_lock) + LOCK[0] * a_lock)
                    g = bg * (1 - a_lock) + LOCK[1] * a_lock
                    b = bb * (1 - a_lock) + LOCK[2] * a_lock
                    w = a_bg / (SS * SS)
                    acc[0] += r * w
                    acc[1] += g * w
                    acc[2] += b * w
                    acc[3] += w
            a = acc[3]
            if a <= 0.0001:
                row[px * 4:px * 4 + 4] = b"\x00\x00\x00\x00"
                continue
            row[px * 4 + 0] = max(0, min(255, int(round(acc[0] / a))))
            row[px * 4 + 1] = max(0, min(255, int(round(acc[1] / a))))
            row[px * 4 + 2] = max(0, min(255, int(round(acc[2] / a))))
            row[px * 4 + 3] = max(0, min(255, int(round(a * 255))))
        rows.append(row)
    return rows


def main():
    cache = {}
    targets = [
        (os.path.join(ROOT, "kwinkvault", "ICON.PNG"), 72),
        (os.path.join(ROOT, "kwinkvault", "ICON_256.PNG"), 256),
        (os.path.join(ROOT, "kwinkvault", "app", "ui", "images", "icon_64.png"), 64),
        (os.path.join(ROOT, "kwinkvault", "app", "ui", "images", "icon_256.png"), 256),
        (os.path.join(ROOT, "extension", "icons", "icon-16.png"), 16),
        (os.path.join(ROOT, "extension", "icons", "icon-32.png"), 32),
        (os.path.join(ROOT, "extension", "icons", "icon-48.png"), 48),
        (os.path.join(ROOT, "extension", "icons", "icon-128.png"), 128),
    ]
    for path, size in targets:
        if size not in cache:
            cache[size] = render(size)
        write_png(path, size, size, cache[size])
        print(f"  ✅ {os.path.relpath(path, ROOT)} ({size}x{size})")


if __name__ == "__main__":
    print("🎨 生成图标…")
    main()
