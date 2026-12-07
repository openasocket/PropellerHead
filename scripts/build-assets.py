#!/usr/bin/env python3
"""
Builds PropellerHead character/hero logo options, transparent & dark-mode die-cut stickers,
multi-resolution favicon.ico & application icons, and Architectural Blueprint & Systems Engineering
Hero Banners, GitHub Repo Pill Badges, and Verification Seals in both:
  - Drafting Vellum Light (architectural cyanotype/grid light mode)
  - CAD Engineering Dark (cobalt/cyan/amber blueprint dark mode)
"""

import base64
import math
import os
import sys
import xml.etree.ElementTree as ET
from collections import deque
from xml.sax.saxutils import escape as xml_escape
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(ROOT, "assets")
OPTIONS = os.path.join(ASSETS, "options")


def load_mono_font(size, bold=True):
    linux_bold = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        "/usr/share/fonts/truetype/ubuntu/UbuntuMono-B.ttf",
        "/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf",
    ]
    linux_reg = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
        "/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf",
        "/usr/share/fonts/truetype/ubuntu/UbuntuMono-B.ttf",
    ]
    win_bold = [
        "C:\\Windows\\Fonts\\consolab.ttf",
        "C:\\Windows\\Fonts\\consola.ttf",
        "C:\\Windows\\Fonts\\courbd.ttf",
        "C:\\Windows\\Fonts\\cour.ttf",
    ]
    win_reg = [
        "C:\\Windows\\Fonts\\consola.ttf",
        "C:\\Windows\\Fonts\\consolab.ttf",
        "C:\\Windows\\Fonts\\cour.ttf",
        "C:\\Windows\\Fonts\\courbd.ttf",
    ]
    candidates = [
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/Library/Fonts/Courier New Bold.ttf" if bold else "/Library/Fonts/Courier New.ttf",
        *(linux_bold if bold else linux_reg),
        *(win_bold if bold else win_reg),
    ]
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError as exc:
                print(f"Warning: failed to load font {path}: {exc}", file=sys.stderr)
    return ImageFont.load_default()


def draw_blueprint_grid(draw, x0, y0, x1, y1, step=32, color=(56, 189, 248, 18)):
    for x in range(x0, x1, step):
        draw.line((x, y0, x, y1), fill=color, width=1)
    for y in range(y0, y1, step):
        draw.line((x0, y, x1, y), fill=color, width=1)


def extract_clean_character_rgba(img_path, target_size=880):
    """
    Takes either a transparent die-cut cutout or a white-background black-ink portrait,
    normalizes it to grayscale ink with clean transparency, crops tightly to the character
    bust & ink accents, and returns (clean_rgba, die_cut_sticker_rgba, light_bg_rgba).
    """
    src = Image.open(img_path).convert("RGBA")
    w, h = src.size
    px = src.load()

    corners = (px[0, 0][3], px[w - 1, 0][3], px[0, h - 1][3], px[w - 1, h - 1][3])
    is_transparent_cutout = all(a < 20 for a in corners)

    out = Image.new("RGBA", (w, h), (255, 255, 255, 0))
    out_px = out.load()
    min_x, min_y, max_x, max_y = w, h, 0, 0

    if is_transparent_cutout:
        for y in range(h):
            for x in range(w):
                r, g, b, a = px[x, y]
                if a == 0:
                    continue
                lum = int(0.299 * r + 0.587 * g + 0.114 * b)
                out_px[x, y] = (lum, lum, lum, a)
                if a > 10:
                    if x < min_x:
                        min_x = x
                    if x > max_x:
                        max_x = x
                    if y < min_y:
                        min_y = y
                    if y > max_y:
                        max_y = y
    else:
        visited = [[False] * w for _ in range(h)]
        q = deque()

        def is_bg_white(r, g, b):
            return r > 235 and g > 235 and b > 235

        for x in range(w):
            for y in (0, h - 1):
                r, g, b, _ = px[x, y]
                if is_bg_white(r, g, b) and not visited[y][x]:
                    visited[y][x] = True
                    q.append((x, y))
        for y in range(h):
            for x in (0, w - 1):
                r, g, b, _ = px[x, y]
                if is_bg_white(r, g, b) and not visited[y][x]:
                    visited[y][x] = True
                    q.append((x, y))

        while q:
            cx, cy = q.popleft()
            for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                if 0 <= nx < w and 0 <= ny < h and not visited[ny][nx]:
                    r, g, b, _ = px[nx, ny]
                    if is_bg_white(r, g, b):
                        visited[ny][nx] = True
                        q.append((nx, ny))

        for y in range(h):
            row_v = visited[y]
            for x in range(w):
                if row_v[x]:
                    continue
                r, g, b, _ = px[x, y]
                lum = int(0.299 * r + 0.587 * g + 0.114 * b)
                out_px[x, y] = (lum, lum, lum, 255)
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y

    if max_x <= min_x or max_y <= min_y:
        cropped = src
    else:
        pad = int(max(max_x - min_x, max_y - min_y) * 0.06)
        c_box = (
            max(0, min_x - pad),
            max(0, min_y - pad),
            min(w, max_x + pad + 1),
            min(h, max_y + pad + 1),
        )
        cropped = out.crop(c_box)

    cw, ch = cropped.size
    side = max(cw, ch)
    sq_pre = Image.new("RGBA", (side, side), (255, 255, 255, 0))
    sq_pre.paste(cropped, ((side - cw) // 2, (side - ch) // 2), cropped)
    sq = sq_pre.resize((target_size, target_size), Image.Resampling.LANCZOS)

    # Smooth organic rounded die-cut white sticker border version (pure white RGB at soft alpha)
    alpha = sq.split()[3]
    blurred = alpha.filter(ImageFilter.GaussianBlur(radius=14))
    dilated = blurred.point(lambda p: 255 if p > 8 else 0).filter(ImageFilter.GaussianBlur(radius=1.4))
    sticker = Image.new("RGBA", (target_size, target_size), (255, 255, 255, 255))
    sticker.putalpha(dilated)
    sticker = Image.alpha_composite(sticker, sq)

    light_pre = Image.new("RGBA", (side, side), (255, 255, 255, 255))
    light_pre = Image.alpha_composite(light_pre, sq_pre)
    light_bg = light_pre.resize((target_size, target_size), Image.Resampling.LANCZOS)

    return sq, sticker, light_bg


def build_app_icon_styles(sticker_rgba, clean_rgba):
    """
    Produces 3 application icon & favicon options (512x512 master each) in Architectural Blueprint palette:
      1. Style 1 (Crew Dark Squircle): Rounded dark squircle (#0c121b) + centered white die-cut sticker
      2. Style 2 (CAD Blueprint Squircle): Rounded squircle (#081220) with cyan/cobalt border & amber indicator
      3. Style 3 (Circular Blueprint Medallion): Circular token with cobalt/cyan ring & oversized character head
    """
    size = 512

    s1 = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d1 = ImageDraw.Draw(s1)
    d1.rounded_rectangle((0, 0, size - 1, size - 1), radius=int(size * 0.20), fill=(12, 18, 27, 255))
    char_s1 = sticker_rgba.resize((int(size * 0.86), int(size * 0.86)), Image.Resampling.LANCZOS)
    offset1 = (size - char_s1.size[0]) // 2
    s1.paste(char_s1, (offset1, offset1), char_s1)

    s2 = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d2 = ImageDraw.Draw(s2)
    d2.rounded_rectangle((16, 16, size - 16, size - 16), radius=108, fill=(8, 18, 32, 255), outline=(56, 189, 248, 240), width=8)
    d2.rounded_rectangle((28, 28, size - 28, size - 28), radius=96, fill=(13, 27, 46, 255), outline=(245, 158, 11, 130), width=3)
    char_s2 = sticker_rgba.resize((int(size * 0.82), int(size * 0.82)), Image.Resampling.LANCZOS)
    offset2 = (size - char_s2.size[0]) // 2
    s2.paste(char_s2, (offset2, offset2 + 4), char_s2)
    d2.ellipse((size - 84, size - 84, size - 44, size - 44), fill=(245, 158, 11, 255), outline=(8, 18, 32, 255), width=6)

    s3 = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d3 = ImageDraw.Draw(s3)
    d3.ellipse((16, 16, size - 16, size - 16), fill=(10, 21, 36, 255), outline=(2, 132, 199, 245), width=10)
    d3.ellipse((32, 32, size - 32, size - 32), fill=(15, 31, 52, 255), outline=(56, 189, 248, 180), width=4)
    char_s3 = sticker_rgba.resize((int(size * 0.80), int(size * 0.80)), Image.Resampling.LANCZOS)
    offset3 = (size - char_s3.size[0]) // 2
    s3.paste(char_s3, (offset3, offset3), char_s3)

    return s1, s2, s3


def save_icon_pack(master_rgba, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    for sz in (512, 256, 128, 64, 32, 16):
        resized = master_rgba.resize((sz, sz), Image.Resampling.LANCZOS)
        resized.save(os.path.join(out_dir, f"icon-{sz}.png"), "PNG")
    apple = master_rgba.resize((180, 180), Image.Resampling.LANCZOS)
    apple.save(os.path.join(out_dir, "apple-touch-icon.png"), "PNG")
    ico_base = master_rgba.resize((256, 256), Image.Resampling.LANCZOS)
    ico_base.save(
        os.path.join(out_dir, "favicon.ico"),
        format="ICO",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
    )


def render_hero_banner(clean_rgba, theme="dark"):
    """
    Renders the 1760x920 (880px display width) Architectural Blueprint hero banner in either:
      - theme="dark": CAD Engineering Dark (#07101c navy blueprint grid + cyan/cobalt/amber accents)
      - theme="light": Drafting Vellum Light (#f5f8fc cyanotype vellum grid + cobalt/navy/amber accents)
    """
    W, H = 1760, 920
    is_light = theme == "light"

    bg_outer = (244, 247, 252, 255) if is_light else (7, 14, 24, 255)
    bg_inner = (247, 250, 254, 255) if is_light else (9, 18, 31, 255)
    frame_stroke = (2, 132, 199, 255) if is_light else (56, 189, 248, 255)
    grid_col = (233, 241, 250, 255) if is_light else (14, 27, 45, 255)

    img = Image.new("RGBA", (W, H), bg_outer)
    d = ImageDraw.Draw(img, "RGBA")
    d.rounded_rectangle((4, 4, W - 5, H - 5), radius=34, fill=bg_inner, outline=frame_stroke, width=3)
    draw_blueprint_grid(d, 14, 14, W - 14, H - 14, step=36, color=grid_col)

    # Blueprint watermark of Decomp Danny on the left half
    wm_size = 540
    wm_src = clean_rgba.resize((wm_size, wm_size), Image.Resampling.LANCZOS)
    wm_tinted = Image.new("RGBA", (wm_size, wm_size), (0, 0, 0, 0))
    src_px = wm_src.load()
    dst_px = wm_tinted.load()
    for y in range(wm_size):
        for x in range(wm_size):
            r, g, b, a = src_px[x, y]
            if a > 20:
                lum = (r + g + b) / 3.0
                if is_light:
                    if lum < 128:
                        dst_px[x, y] = (186, 214, 242, 125)
                    else:
                        dst_px[x, y] = (232, 241, 250, 70)
                else:
                    if lum < 128:
                        dst_px[x, y] = (12, 34, 58, 175)
                    else:
                        dst_px[x, y] = (24, 78, 124, 95)
    img.paste(wm_tinted, (120, 190), wm_tinted)

    div_x = 768
    d.line((div_x, 74, div_x, H - 74), fill=frame_stroke, width=3)

    f_path = load_mono_font(22, bold=False)
    f_code = load_mono_font(16, bold=False)
    f_mode = load_mono_font(20, bold=True)
    f_h1 = load_mono_font(78, bold=True)
    f_lead = load_mono_font(22, bold=False)
    f_col_hdr = load_mono_font(26, bold=True)
    f_col_sub = load_mono_font(16, bold=False)
    f_box_b = load_mono_font(19, bold=True)
    f_box_g = load_mono_font(19, bold=False)
    f_box_m = load_mono_font(17, bold=False)
    f_foot = load_mono_font(16, bold=False)

    c_muted = (82, 104, 128, 255) if is_light else (118, 144, 170, 255)
    c_code_base = (15, 23, 42, 255) if is_light else (216, 228, 242, 255)
    c_cyan = (3, 105, 161, 255) if is_light else (56, 189, 248, 255)
    c_cobalt = (29, 78, 216, 255) if is_light else (96, 165, 250, 255)
    c_amber = (180, 83, 9, 255) if is_light else (245, 158, 11, 255)
    c_head = (12, 24, 44, 255) if is_light else (242, 247, 252, 255)
    c_lead = (30, 41, 59, 255) if is_light else (196, 212, 228, 255)
    c_box_bg = (234, 243, 253, 255) if is_light else (12, 24, 42, 255)

    d.text((54, 62), "~/propellerhead/v0.2  [ARCHITECTURAL BLUEPRINT]", fill=c_muted, font=f_path)

    code_lines = [
        ("// 1. Forward Decomp: conflict-free parallel DAG slices", c_cyan),
        ("export const dag = validateDagSlices([", c_code_base),
        ('  { id: "S1", files: ["hooks/decomp.js"], dependsOn: [] },', c_cobalt),
        ('  { id: "S2", files: ["hooks/guard.js"],  dependsOn: ["S1"] },', c_cobalt),
        ('  { id: "S3", files: ["hooks/prompt.js"], dependsOn: ["S1"] },', c_cobalt),
        ("]); // disjoint files at depth 1 -> 0 merge collisions", c_cyan),
        ("", (0, 0, 0, 0)),
        ("// 2. Pre-Mortem at load (.neckbeard.json: 500 req/s)", c_cyan),
        ("// Guard state-race & partial-write before writing code.", c_amber),
        ("const tmp = `${storeFile}.${process.pid}.tmp`;", c_code_base),
        ("fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });", c_code_base),
        ("fs.renameSync(tmp, storeFile); // atomic swap, 0 corrupt reads", c_amber),
        ("", (0, 0, 0, 0)),
        ("// 3. Post-Mortem Analysis: T0 -> divergence -> root fix", c_cyan),
        ("// BANNED SYMPTOM TRAP: No empty try/catch around render().", c_amber),
        ("export function verifyCausalChain(chain) {", c_code_base),
        ("  if (!chain.rootMechanism || !chain.symptomTrapRejected) {", c_amber),
        ('    throw new Error("Prove T0 root cause & ban symptom trap");', c_cobalt),
        ("  }", c_code_base),
        ("  return scanSiblingVariants(chain, architecture.flows);", c_cyan),
        ("}", c_code_base),
    ]
    cy = 122
    for text, col in code_lines:
        if text:
            d.text((54, cy), text, fill=col, font=f_code)
        cy += 34

    rx = 816
    d.ellipse((rx, 112, rx + 18, 112 + 18), fill=c_amber)
    d.text((rx + 30, 109), "ARCHITECTURAL DECOMPOSITION & POST-MORTEM ENGINE", fill=c_cyan, font=f_mode)
    d.text((rx, 154), "PropellerHead", fill=c_head, font=f_h1)

    d.text((rx, 274), "You name the feature or the bug. He slices monoliths into", fill=c_lead, font=f_lead)
    d.text((rx, 310), "conflict-free work units and fixes failures at the true root.", fill=c_lead, font=f_lead)

    pillars = [
        ("Atomic DAG", c_cyan, "disjoint file scope", "0 merge collisions", rx),
        ("Pre-Mortem", c_cobalt, "tested at your load", "races caught early", rx + 228),
        ("Root-Proven", c_amber, "T0 causal chain", "0 symptom patches", rx + 456),
        ("Immunized", c_head, "sibling flows swept", "invariant locked", rx + 684),
    ]
    for title, col, l1, l2, px in pillars:
        d.text((px, 424), title, fill=col, font=f_col_hdr)
        d.text((px, 480), l1, fill=c_muted, font=f_col_sub)
        d.text((px, 506), l2, fill=c_muted, font=f_col_sub)

    d.rounded_rectangle((rx, 578, W - 52, 772), radius=18, fill=c_box_bg, outline=frame_stroke, width=2)
    d.text((rx + 28, 606), '"Zero tangled monoliths. Zero band-aid symptom patches."', fill=c_head, font=f_box_b)
    d.text((rx + 28, 652), "Ban the downstream try/catch. Fix the upstream state transition once.", fill=c_cyan, font=f_box_g)
    d.text((rx + 28, 694), "Persists DAG slices, pre-mortems, causal chains & invariants (.propellerhead.json)", fill=c_lead, font=f_box_m)
    d.text((rx + 28, 724), "and coordinates seamlessly with RainMaker, NeckBeard, Hipster & EdgeLord.", fill=c_lead, font=f_box_m)

    d.text((rx, 816), "Claude Code · Codex · Copilot · Cursor · Antigravity · Gemini CLI · Grok · Pi · OpenCode", fill=c_muted, font=f_foot)
    return img


def render_repo_badge(sticker_rgba, clean_rgba=None, variant=1, theme="dark"):
    """
    Renders 2x retina (936x56 -> 468x28 display) GitHub repo / README pill badge in Architectural
    Blueprint Cyan/Cobalt/Amber palette for both CAD Engineering Dark and Drafting Vellum Light.
    """
    W, H = 936, 56
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    is_light = theme == "light"

    if is_light:
        border_col = (2, 132, 199, 215)
        left_bg = (242, 247, 253, 255)
        right_bg = (231, 241, 252, 255)
        title_col = (12, 24, 44, 255)
        sep_col = (100, 116, 139, 255)
        dot_col = (217, 119, 6, 255)
        c_cyan = (3, 105, 161, 255)
        c_cobalt = (29, 78, 216, 255)
        c_amber = (180, 83, 9, 255)
    else:
        border_col = (56, 189, 248, 210)
        left_bg = (8, 17, 29, 255)
        right_bg = (13, 28, 48, 255)
        title_col = (240, 246, 252, 255)
        sep_col = (128, 148, 170, 255)
        dot_col = (245, 158, 11, 255)
        c_cyan = (56, 189, 248, 255)
        c_cobalt = (96, 165, 250, 255)
        c_amber = (245, 158, 11, 255)

    if variant == 1:
        t1, c1 = "✓ CLEAN BOUNDARIES", c_cyan
        t2, c2 = "FAILURE-TESTED", c_cobalt
        t3, c3 = "ROOT-CAUSE FIXED", c_amber
    elif variant == 2:
        t1, c1 = "✓ MODULAR CODE", c_cyan
        t2, c2 = "STRESS-TESTED", c_cobalt
        t3, c3 = "0 SYMPTOM PATCHES", c_amber
    else:
        t1, c1 = "✓ CLEANLY SLICED", c_cyan
        t2, c2 = "FAULT-HARDENED", c_cobalt
        t3, c3 = "FIXED AT THE ROOT", c_amber

    split_x = 278
    d.rounded_rectangle((1, 1, W - 2, H - 2), radius=12, fill=left_bg, outline=border_col, width=2)
    d.rounded_rectangle((split_x, 2, W - 3, H - 3), radius=10, fill=right_bg)
    d.rectangle((split_x, 2, split_x + 12, H - 3), fill=right_bg)
    d.line((split_x, 2, split_x, H - 2), fill=border_col, width=2)

    avatar_src = clean_rgba if (is_light and clean_rgba is not None) else sticker_rgba
    mini = avatar_src.resize((46, 46), Image.Resampling.LANCZOS)
    img.paste(mini, (12, 5), mini)
    d.ellipse((46, 37, 56, 47), fill=dot_col)

    font_title = load_mono_font(22, bold=True)
    font_item = load_mono_font(18, bold=True)

    d.text((68, 16), "PROPELLERHEAD", fill=title_col, font=font_title)

    x_cursor = split_x + 18
    for idx, (label, col) in enumerate(((t1, c1), (t2, c2), (t3, c3))):
        d.text((x_cursor, 18), label, fill=col, font=font_item)
        bbox = d.textbbox((x_cursor, 18), label, font=font_item)
        x_cursor = bbox[2] + 12
        if idx < 2:
            d.text((x_cursor, 18), "·", fill=sep_col, font=font_item)
            x_cursor += 15

    return img


def load_seal_bold_mono_font(size):
    """Loads a bold monospace font for seal pills with Menlo Bold index support."""
    candidates = [
        ("/System/Library/Fonts/Menlo.ttc", 1),
        ("/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf", 0),
        ("/usr/share/fonts/TTF/DejaVuSansMono-Bold.ttf", 0),
        ("/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf", 0),
        ("/usr/share/fonts/truetype/liberation2/LiberationMono-Bold.ttf", 0),
        ("/usr/share/fonts/liberation-mono/LiberationMono-Bold.ttf", 0),
        ("/usr/share/fonts/truetype/ubuntu/UbuntuMono-B.ttf", 0),
        ("C:\\Windows\\Fonts\\consolab.ttf", 0),
        ("/System/Library/Fonts/Supplemental/Courier New Bold.ttf", 0),
        ("/Library/Fonts/Courier New Bold.ttf", 0),
    ]
    for path, idx in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size, index=idx)
            except (OSError, TypeError):
                try:
                    return ImageFont.truetype(path, size)
                except OSError:
                    continue
    return load_mono_font(size, bold=True)


def _star4_points(cx, cy, r_outer, r_inner):
    pts = []
    for i in range(8):
        ang = -math.pi / 2 + i * (math.pi / 4)
        r = r_outer if i % 2 == 0 else r_inner
        pts.append((cx + math.cos(ang) * r, cy + math.sin(ang) * r))
    return pts


def _rosette_points(cx, cy, r_outer, notches, tooth_depth):
    pts = []
    total = notches * 2
    r_inner = r_outer - tooth_depth
    for i in range(total):
        ang = -math.pi / 2 + i * (2 * math.pi / total)
        r = r_outer if i % 2 == 0 else r_inner
        pts.append((cx + math.cos(ang) * r, cy + math.sin(ang) * r))
    return pts


def render_repo_seal(sticker_rgba, clean_rgba=None, variant=1, theme="dark", persona_label="DECOMP DANNY"):
    """
    Renders the canonical 512x512 serrated tax-stamp verification medallion (2x supersampled)
    with transparent outer background, 36 serrated teeth, 6 non-clipped perimeter stars,
    monochrome comic-ink die-cut portrait alpha-composited over themed surface, top identity
    pill, and bottom verification ribbon with geometric vector checkmark + 4-point star.
    """
    S = 2
    W = H = 512 * S
    cx = cy = 256 * S
    is_light = theme == "light"

    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    if is_light:
        ground = (245, 248, 252, 255)      # #F5F8FC Drafting Vellum Light
        surface = (233, 241, 250, 255)     # #E9F1FA Cyanotype Surface
        ink = (12, 24, 44, 255)            # #0C182C Blueprint Ink
        accent = (2, 132, 199, 255)        # #0284C7 Blueprint Cobalt
        accent2 = (217, 119, 6, 255)       # #D97706 Drafting Amber
        ribbon_fill = (3, 105, 161, 255)   # #0369A1 Deep Blueprint Blue (WCAG AA >= 5.9:1 w/ #FFF)
        rim_outline = (12, 24, 44, 64)
    else:
        ground = (8, 17, 29, 255)          # #08111D CAD Engineering Dark
        surface = (13, 28, 48, 255)        # #0D1C30 Blueprint Navy Surface
        ink = (240, 246, 252, 255)         # #F0F6FC Drafting Cream
        accent = (56, 189, 248, 255)       # #38BDF8 Blueprint Cyan
        accent2 = (245, 158, 11, 255)      # #F59E0B Signal Amber
        ribbon_fill = (3, 105, 161, 255)   # #0369A1 Deep Blueprint Blue (WCAG AA >= 5.9:1 w/ #FFF)
        rim_outline = (240, 246, 252, 55)

    # 1. Outer 36-tooth serrated tax-stamp rosette
    rosette = _rosette_points(cx, cy, 238 * S, 36, 16 * S)
    draw.polygon(rosette, fill=accent)

    # 2. Inner verification ring band
    r_band = 210 * S
    draw.ellipse([cx - r_band, cy - r_band, cx + r_band, cy + r_band], fill=ground)

    r_ring1 = 203 * S
    draw.ellipse([cx - r_ring1, cy - r_ring1, cx + r_ring1, cy + r_ring1], outline=accent2, width=5 * S)

    r_ring2 = 182 * S
    draw.ellipse([cx - r_ring2, cy - r_ring2, cx + r_ring2, cy + r_ring2], outline=accent, width=int(2.5 * S))

    # 3. 6 perimeter 4-point stars along open left/right ring arcs (2, 3, 4, 8, 9, 10 o'clock)
    for i in (0, 1, 5, 6, 7, 11):
        ang = i * (2 * math.pi / 12)
        sx = cx + math.cos(ang) * (192.5 * S)
        sy = cy + math.sin(ang) * (192.5 * S)
        star_col = accent2 if i in (0, 6) else accent
        draw.polygon(_star4_points(sx, sy, 8.0 * S, 2.8 * S), fill=star_col)

    # 4. Centerpiece circular portrait medallion
    med_cx, med_cy = cx, 256 * S
    r_med = 156 * S
    draw.ellipse([med_cx - r_med, med_cy - r_med, med_cx + r_med, med_cy + r_med], fill=surface)

    r_clip = 150 * S
    portrait_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    char_size = int(286 * S)
    char_resized = sticker_rgba.resize((char_size, char_size), Image.Resampling.LANCZOS)
    px = int(med_cx - char_size // 2)
    py = int(med_cy - char_size // 2 + 9 * S)
    portrait_layer.alpha_composite(char_resized, (px, py))

    clip_mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(clip_mask).ellipse(
        [med_cx - r_clip, med_cy - r_clip, med_cx + r_clip, med_cy + r_clip],
        fill=255,
    )
    r_ch, g_ch, b_ch, a_ch = portrait_layer.split()
    clipped_alpha = Image.composite(a_ch, Image.new("L", (W, H), 0), clip_mask)
    clipped_portrait = Image.merge("RGBA", (r_ch, g_ch, b_ch, clipped_alpha))
    img.alpha_composite(clipped_portrait)

    draw.ellipse(
        [med_cx - r_med, med_cy - r_med, med_cx + r_med, med_cy + r_med],
        outline=accent,
        width=int(4.5 * S),
    )
    r_inner_rim = 149 * S
    draw.ellipse(
        [med_cx - r_inner_rim, med_cy - r_inner_rim, med_cx + r_inner_rim, med_cy + r_inner_rim],
        outline=rim_outline,
        width=int(1.5 * S),
    )

    # 5. Top identity pill: PROPELLERHEAD · DECOMP DANNY / DANI
    top_w, top_h = 306 * S, 40 * S
    top_x = cx - top_w // 2
    top_y = 54 * S
    draw.rounded_rectangle(
        [top_x, top_y, top_x + top_w, top_y + top_h],
        radius=20 * S,
        fill=ground,
        outline=accent,
        width=3 * S,
    )
    top_label = f"PROPELLERHEAD · {persona_label}"
    top_size = 14.5 * S
    f_top = load_seal_bold_mono_font(int(round(top_size)))
    tb = draw.textbbox((0, 0), top_label, font=f_top)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    while tw > 274 * S and top_size > 12 * S:
        top_size -= 0.5 * S
        f_top = load_seal_bold_mono_font(int(round(top_size)))
        tb = draw.textbbox((0, 0), top_label, font=f_top)
        tw, th = tb[2] - tb[0], tb[3] - tb[1]
    draw.text(
        (cx - tw / 2 - tb[0], top_y + (top_h - th) / 2 - tb[1]),
        top_label,
        fill=ink,
        font=f_top,
    )

    # 6. Bottom verification ribbon pill: [check] <VERDICT> [4-point star]
    bot_w, bot_h = 312 * S, 44 * S
    bot_x = cx - bot_w // 2
    bot_y = 406 * S
    draw.rounded_rectangle(
        [bot_x, bot_y, bot_x + bot_w, bot_y + bot_h],
        radius=22 * S,
        fill=ribbon_fill,
        outline=ground,
        width=int(3.5 * S),
    )
    if variant == 2:
        bot_label = "DAG & ROOT VERIFIED"
    elif variant == 3:
        bot_label = "ROOT-CAUSE VERIFIED"
    else:
        bot_label = "3-GATE VERIFIED"

    check_w = 14 * S
    star_w = 14 * S
    gap = 11 * S
    bot_size = 16 * S
    f_bot = load_seal_bold_mono_font(int(round(bot_size)))
    bb = draw.textbbox((0, 0), bot_label, font=f_bot)
    bw, bh = bb[2] - bb[0], bb[3] - bb[1]
    total_w = check_w + gap + bw + gap + star_w
    while total_w > 284 * S and bot_size > 12 * S:
        bot_size -= 0.5 * S
        f_bot = load_seal_bold_mono_font(int(round(bot_size)))
        bb = draw.textbbox((0, 0), bot_label, font=f_bot)
        bw, bh = bb[2] - bb[0], bb[3] - bb[1]
        total_w = check_w + gap + bw + gap + star_w

    start_x = cx - total_w / 2
    mid_y = bot_y + bot_h / 2

    # Vector checkmark (left)
    ck_x = start_x
    draw.line(
        [
            (ck_x, mid_y + 1 * S),
            (ck_x + 4.5 * S, mid_y + 5.5 * S),
            (ck_x + 13 * S, mid_y - 5.5 * S),
        ],
        fill=(255, 255, 255, 255),
        width=int(2.8 * S),
        joint="curve",
    )
    # Centered label
    text_x = start_x + check_w + gap
    draw.text(
        (text_x - bb[0], mid_y - bh / 2 - bb[1]),
        bot_label,
        fill=(255, 255, 255, 255),
        font=f_bot,
    )
    # Vector 4-point star (right)
    star_cx = text_x + bw + gap + star_w / 2
    draw.polygon(_star4_points(star_cx, mid_y, 7.2 * S, 2.5 * S), fill=(255, 255, 255, 255))

    return img.resize((512, 512), Image.Resampling.LANCZOS)


def xml_attr_escape(text):
    return xml_escape(str(text), {'"': '&quot;', "'": '&apos;'})


def xml_comment(text):
    value = str(text)
    if "--" in value or value.endswith("-"):
        raise ValueError("Invalid XML comment: must not contain '--' or end with '-'")
    return f"<!-- {value} -->"


def embed_png_in_svg(png_path, svg_path, width, height, view_w, view_h, title, aria):
    with open(png_path, "rb") as f:
        b64 = base64.b64encode(f.read()).decode("ascii")
    w = int(width)
    h = int(height)
    vw = int(view_w)
    vh = int(view_h)
    safe_aria = xml_attr_escape(aria)
    safe_title = xml_escape(str(title))
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" '
        f'viewBox="0 0 {vw} {vh}" role="img" aria-label="{safe_aria}">\n'
        f"  <title>{safe_title}</title>\n"
        f'  <image href="data:image/png;base64,{b64}" x="0" y="0" width="{vw}" height="{vh}"/>\n'
        f"</svg>\n"
    )
    ET.fromstring(svg)
    with open(svg_path, "w", encoding="utf-8") as f:
        f.write(svg)


def build_character_comparison_sheet(processed_options):
    card_w, card_h = 620, 420
    rows = 1 if len(processed_options) <= 2 else 2
    sheet = Image.new("RGBA", (card_w * 2 + 48, card_h * rows + 110), (9, 18, 31, 255))
    d = ImageDraw.Draw(sheet)
    f_header = load_mono_font(24, bold=True)
    f_title = load_mono_font(18, bold=True)
    f_sub = load_mono_font(13, bold=False)

    d.text((24, 20), "PROPELLERHEAD CHARACTER / HERO OPTIONS (Drafting Vellum Light & CAD Dark)", fill=(240, 246, 252, 255), font=f_header)
    d.text((24, 52), "Each persona includes Drafting Vellum Light (logo.png) and CAD Engineering Dark Sticker (logo-dark.png)", fill=(56, 189, 248, 255), font=f_sub)

    positions = [(16, 86), (card_w + 32, 86), (16, card_h + 98), (card_w + 32, card_h + 98)]
    for idx, item in enumerate(processed_options[:4]):
        x0, y0 = positions[idx]
        d.rounded_rectangle((x0, y0, x0 + card_w, y0 + card_h), radius=16, fill=(13, 27, 46, 255), outline=(56, 189, 248, 175), width=2)
        d.text((x0 + 18, y0 + 14), item["title"], fill=(56, 189, 248, 255), font=f_title)
        d.text((x0 + 18, y0 + 40), item["subtitle"], fill=(196, 212, 228, 255), font=f_sub)

        d.rounded_rectangle((x0 + 18, y0 + 70, x0 + 300, y0 + card_h - 18), radius=12, fill=(255, 255, 255, 255))
        light_thumb = item["light"].resize((260, 260), Image.Resampling.LANCZOS)
        sheet.paste(light_thumb, (x0 + 29, y0 + 86), light_thumb)
        d.text((x0 + 72, y0 + card_h - 42), "Drafting Light (logo.png)", fill=(15, 23, 42, 255), font=f_sub)

        d.rounded_rectangle((x0 + 318, y0 + 70, x0 + card_w - 18, y0 + card_h - 18), radius=12, fill=(8, 17, 29, 255), outline=(56, 189, 248, 90), width=1)
        dark_thumb = item["sticker"].resize((260, 260), Image.Resampling.LANCZOS)
        sheet.paste(dark_thumb, (x0 + 329, y0 + 86), dark_thumb)
        d.text((x0 + 365, y0 + card_h - 42), "CAD Dark (logo-dark.png)", fill=(196, 212, 228, 255), font=f_sub)

    out_path = os.path.join(OPTIONS, "character-options-sheet.png")
    sheet.save(out_path, "PNG")
    return out_path


def build_icons_and_badges_sheet(s1, s2, s3, b1, b2, b3, seal1, seal2):
    W, H = 1288, 760
    sheet = Image.new("RGBA", (W, H), (9, 18, 31, 255))
    d = ImageDraw.Draw(sheet)
    f_hdr = load_mono_font(22, bold=True)
    f_title = load_mono_font(16, bold=True)
    f_sub = load_mono_font(13, bold=False)

    d.text((24, 18), "APP ICON / FAVICON.ICO OPTIONS  &  ARCHITECTURAL BLUEPRINT BADGE OPTIONS", fill=(240, 246, 252, 255), font=f_hdr)

    icon_cards = [
        ("Icon Style 1: Crew Dark Squircle", "Rounded dark squircle (#0c121b) + die-cut sticker", s1),
        ("Icon Style 2: CAD Blueprint Squircle", "Blueprint tile (#081220) + cyan border + amber dot", s2),
        ("Icon Style 3: Circular Blueprint Medallion", "Circular avatar token for GitHub, Slack & browser", s3),
    ]
    for idx, (title, sub, icon_img) in enumerate(icon_cards):
        x0 = 24 + idx * 418
        y0 = 58
        d.rounded_rectangle((x0, y0, x0 + 402, y0 + 250), radius=14, fill=(13, 27, 46, 255), outline=(56, 189, 248, 160), width=2)
        d.text((x0 + 16, y0 + 12), title, fill=(56, 189, 248, 255), font=f_title)
        d.text((x0 + 16, y0 + 36), sub, fill=(196, 212, 228, 255), font=f_sub)
        for sz_idx, (disp_sz, label) in enumerate(((140, "512px / 256px"), (72, "64px"), (36, "32px"), (20, "16px .ico"))):
            thumb = icon_img.resize((disp_sz, disp_sz), Image.Resampling.LANCZOS)
            px_x = x0 + 20 + (0 if sz_idx == 0 else 155 + (sz_idx - 1) * 82)
            px_y = y0 + 72 + (140 - disp_sz) // 2
            sheet.paste(thumb, (px_x, px_y), thumb)
            d.text((px_x, y0 + 220), label, fill=(132, 152, 174, 255), font=f_sub)

    d.rounded_rectangle((24, 326, 636, 740), radius=14, fill=(13, 27, 46, 255), outline=(56, 189, 248, 160), width=2)
    d.text((40, 342), "GitHub Repo / README Pill Badges (CAD Dark & Drafting Light)", fill=(56, 189, 248, 255), font=f_title)
    badge_rows = [
        ("Attestation 1 (Clean Boundaries · Failure-Tested · Root-Cause Fixed):", b1),
        ("Attestation 2 (Modular Code · Stress-Tested · 0 Symptom Patches):", b2),
        ("Attestation 3 (Cleanly Sliced · Fault-Hardened · Fixed at the Root):", b3),
    ]
    by = 382
    for label, b_img in badge_rows:
        d.text((40, by), label, fill=(196, 212, 228, 255), font=f_sub)
        b_thumb = b_img.resize((560, 34), Image.Resampling.LANCZOS)
        sheet.paste(b_thumb, (40, by + 24), b_thumb)
        by += 112

    d.rounded_rectangle((654, 326, 1264, 740), radius=14, fill=(13, 27, 46, 255), outline=(245, 158, 11, 160), width=2)
    d.text((670, 342), "GitHub Repo Verification Seals (512x512 Serrated Tax-Stamp Medallion)", fill=(245, 158, 11, 255), font=f_title)
    s1_thumb = seal1.resize((264, 264), Image.Resampling.LANCZOS)
    s2_thumb = seal2.resize((264, 264), Image.Resampling.LANCZOS)
    d.text((676, 374), "CAD Engineering Dark (seal-dark.png)", fill=(196, 212, 228, 255), font=f_sub)
    sheet.alpha_composite(s1_thumb, (676, 404))
    d.text((974, 374), "Drafting Vellum Light (seal-light.png)", fill=(196, 212, 228, 255), font=f_sub)
    sheet.alpha_composite(s2_thumb, (974, 404))
    d.text((670, 692), "Unified 512x512 Serrated Rosette · 6 Perimeter Stars · PNG + SVG Exact Parity", fill=(132, 152, 174, 255), font=f_sub)

    out_path = os.path.join(OPTIONS, "icons-and-badges-options-sheet.png")
    sheet.save(out_path, "PNG")
    return out_path


def main():
    os.makedirs(OPTIONS, exist_ok=True)
    raw_specs = [
        ("danny", "danny-cutout.png", "Decomp Danny (Option A): Vintage Inventor Beanie", "Paneled propeller beanie · round glasses · handlebar mustache"),
        ("dani", "dani-cutout.png", "Decomp Dani (Option A): Vintage Inventor Newsboy", "Tilted newsboy propeller cap · round glasses · collar pen"),
    ]

    processed = []
    for key, fname, title, subtitle in raw_specs:
        fpath = os.path.join(OPTIONS, fname)
        if not os.path.exists(fpath):
            print(f"Skipping missing {fpath}")
            continue
        clean, sticker, light = extract_clean_character_rgba(fpath, target_size=880)
        clean.save(os.path.join(OPTIONS, f"{key}-transparent.png"), "PNG")
        sticker.save(os.path.join(OPTIONS, f"{key}-logo-dark.png"), "PNG")
        light.save(os.path.join(OPTIONS, f"{key}-logo.png"), "PNG")
        processed.append({
            "key": key,
            "title": title,
            "subtitle": subtitle,
            "clean": clean,
            "sticker": sticker,
            "light": light,
        })

    if not processed:
        print("No character options found to process.")
        sys.exit(1)

    build_character_comparison_sheet(processed)

    default_choice = processed[0]
    if len(sys.argv) > 1:
        wanted = sys.argv[1].lower()
        for item in processed:
            if wanted in item["key"]:
                default_choice = item
                break

    # Save Danny Light & Dark Logos
    default_choice["light"].save(os.path.join(ASSETS, "logo.png"), "PNG")
    default_choice["sticker"].save(os.path.join(ASSETS, "logo-dark.png"), "PNG")

    # Save Dual-Theme Architectural Blueprint Hero Banners (CAD Dark + Drafting Vellum Light)
    hero_dark = render_hero_banner(default_choice["clean"], theme="dark")
    hero_light = render_hero_banner(default_choice["clean"], theme="light")
    hero_dark.save(os.path.join(ASSETS, "hero-dark.png"), "PNG")
    hero_light.save(os.path.join(ASSETS, "hero-light.png"), "PNG")
    hero_dark.save(os.path.join(ASSETS, "hero.png"), "PNG")
    hero_dark.convert("RGB").save(os.path.join(ASSETS, "hero.jpg"), "JPEG", quality=95)

    # Save Decomp Dani Light & Dark Logos, Badges, and Seals
    dani_choice = next((x for x in processed if x["key"] == "dani"), None)
    if dani_choice:
        dani_choice["light"].save(os.path.join(ASSETS, "logo-dani.png"), "PNG")
        dani_choice["sticker"].save(os.path.join(ASSETS, "logo-dani-dark.png"), "PNG")
        b_dani_dark = render_repo_badge(dani_choice["sticker"], dani_choice["clean"], variant=1, theme="dark")
        b_dani_light = render_repo_badge(dani_choice["sticker"], dani_choice["clean"], variant=1, theme="light")
        b_dani_dark.save(os.path.join(ASSETS, "badge-dani.png"), "PNG")
        b_dani_dark.save(os.path.join(ASSETS, "badge-dani-dark.png"), "PNG")
        b_dani_light.save(os.path.join(ASSETS, "badge-dani-light.png"), "PNG")

        s_dani_dark = render_repo_seal(dani_choice["sticker"], dani_choice["clean"], variant=1, theme="dark", persona_label="DECOMP DANI")
        s_dani_light = render_repo_seal(dani_choice["sticker"], dani_choice["clean"], variant=1, theme="light", persona_label="DECOMP DANI")
        s_dani_dark.save(os.path.join(ASSETS, "seal-dani.png"), "PNG")
        s_dani_dark.save(os.path.join(ASSETS, "seal-dani-dark.png"), "PNG")
        s_dani_light.save(os.path.join(ASSETS, "seal-dani-light.png"), "PNG")
        embed_png_in_svg(
            os.path.join(ASSETS, "seal-dani.png"),
            os.path.join(ASSETS, "seal-dani.svg"),
            512,
            512,
            512,
            512,
            "PropellerHead Verification Seal (Decomp Dani) — 3-Gate Verified (Dark)",
            "PropellerHead Decomp Dani 512x512 serrated verification seal: Atomic, Root-Proven, Immunized",
        )
        embed_png_in_svg(
            os.path.join(ASSETS, "seal-dani-dark.png"),
            os.path.join(ASSETS, "seal-dani-dark.svg"),
            512,
            512,
            512,
            512,
            "PropellerHead Verification Seal (Decomp Dani) — 3-Gate Verified (Dark)",
            "PropellerHead Decomp Dani 512x512 serrated verification seal: Atomic, Root-Proven, Immunized",
        )
        embed_png_in_svg(
            os.path.join(ASSETS, "seal-dani-light.png"),
            os.path.join(ASSETS, "seal-dani-light.svg"),
            512,
            512,
            512,
            512,
            "PropellerHead Verification Seal (Decomp Dani) — 3-Gate Verified (Light)",
            "PropellerHead Decomp Dani 512x512 serrated verification seal: Atomic, Root-Proven, Immunized",
        )

    # Build 3 App Icon & Favicon styles
    s1, s2, s3 = build_app_icon_styles(default_choice["sticker"], default_choice["clean"])
    save_icon_pack(s1, os.path.join(OPTIONS, "icons-style-1-sticker"))
    save_icon_pack(s2, os.path.join(OPTIONS, "icons-style-2-terminal"))
    save_icon_pack(s3, os.path.join(OPTIONS, "icons-style-3-medallion"))

    save_icon_pack(s1, ASSETS)
    s1.save(os.path.join(ASSETS, "app-icon.png"), "PNG")

    # Build Decomp Danny Badges (CAD Dark + Drafting Light + 3 Attestation Variants)
    b1_dark = render_repo_badge(default_choice["sticker"], default_choice["clean"], variant=1, theme="dark")
    b1_light = render_repo_badge(default_choice["sticker"], default_choice["clean"], variant=1, theme="light")
    b2_dark = render_repo_badge(default_choice["sticker"], default_choice["clean"], variant=2, theme="dark")
    b3_dark = render_repo_badge(default_choice["sticker"], default_choice["clean"], variant=3, theme="dark")
    b1_dark.save(os.path.join(OPTIONS, "badge-option-1.png"), "PNG")
    b2_dark.save(os.path.join(OPTIONS, "badge-option-2.png"), "PNG")
    b3_dark.save(os.path.join(OPTIONS, "badge-option-3.png"), "PNG")
    b1_dark.save(os.path.join(ASSETS, "badge.png"), "PNG")
    b1_dark.save(os.path.join(ASSETS, "badge-dark.png"), "PNG")
    b1_light.save(os.path.join(ASSETS, "badge-light.png"), "PNG")
    embed_png_in_svg(
        os.path.join(ASSETS, "badge.png"),
        os.path.join(ASSETS, "badge.svg"),
        468,
        28,
        936,
        56,
        "PropellerHead Verified — Clean Boundaries · Failure-Tested · Root-Cause Fixed",
        "PropellerHead Verified: Clean Boundaries, Failure-Tested, Root-Cause Fixed",
    )

    # Build Decomp Danny Seals (CAD Dark default + Drafting Vellum Light + 3 Attestation Variants)
    seal1_dark = render_repo_seal(default_choice["sticker"], default_choice["clean"], variant=1, theme="dark", persona_label="DECOMP DANNY")
    seal1_light = render_repo_seal(default_choice["sticker"], default_choice["clean"], variant=1, theme="light", persona_label="DECOMP DANNY")
    seal2_dark = render_repo_seal(default_choice["sticker"], default_choice["clean"], variant=2, theme="dark", persona_label="DECOMP DANNY")
    seal3_dark = render_repo_seal(default_choice["sticker"], default_choice["clean"], variant=3, theme="dark", persona_label="DECOMP DANNY")
    seal1_dark.save(os.path.join(OPTIONS, "seal-option-1.png"), "PNG")
    seal2_dark.save(os.path.join(OPTIONS, "seal-option-2.png"), "PNG")
    seal3_dark.save(os.path.join(OPTIONS, "seal-option-3.png"), "PNG")
    seal1_dark.save(os.path.join(ASSETS, "seal.png"), "PNG")
    seal1_dark.save(os.path.join(ASSETS, "seal-dark.png"), "PNG")
    seal1_light.save(os.path.join(ASSETS, "seal-light.png"), "PNG")
    embed_png_in_svg(
        os.path.join(ASSETS, "seal.png"),
        os.path.join(ASSETS, "seal.svg"),
        512,
        512,
        512,
        512,
        "PropellerHead Verification Seal (Decomp Danny) — 3-Gate Verified (Dark)",
        "PropellerHead Decomp Danny 512x512 serrated verification seal: Atomic, Root-Proven, Immunized",
    )
    embed_png_in_svg(
        os.path.join(ASSETS, "seal-dark.png"),
        os.path.join(ASSETS, "seal-dark.svg"),
        512,
        512,
        512,
        512,
        "PropellerHead Verification Seal (Decomp Danny) — 3-Gate Verified (Dark)",
        "PropellerHead Decomp Danny 512x512 serrated verification seal: Atomic, Root-Proven, Immunized",
    )
    embed_png_in_svg(
        os.path.join(ASSETS, "seal-light.png"),
        os.path.join(ASSETS, "seal-light.svg"),
        512,
        512,
        512,
        512,
        "PropellerHead Verification Seal (Decomp Danny) — 3-Gate Verified (Light)",
        "PropellerHead Decomp Danny 512x512 serrated verification seal: Atomic, Root-Proven, Immunized",
    )

    build_icons_and_badges_sheet(s1, s2, s3, b1_dark, b2_dark, b3_dark, seal1_dark, seal1_light)
    print(f"Successfully generated all Drafting Vellum Light & CAD Engineering Dark assets using {default_choice['key']}.")


if __name__ == "__main__":
    main()
