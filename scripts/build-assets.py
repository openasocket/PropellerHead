#!/usr/bin/env python3
"""
Builds PropellerHead character/hero logo options, transparent & dark-mode die-cut stickers,
multi-resolution favicon.ico & application icons (3 icon styles), and GitHub repo/README
badges & verification seals (3 badge/seal styles), modelled directly on NeckBeard's visual suite.
"""

import base64
import io
import os
import sys
from collections import deque
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(ROOT, "assets")
OPTIONS = os.path.join(ASSETS, "options")


def load_mono_font(size, bold=True):
    candidates = [
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/Library/Fonts/Courier New Bold.ttf" if bold else "/Library/Fonts/Courier New.ttf",
    ]
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def extract_clean_character_rgba(img_path, target_size=880):
    """
    Takes a white-background black-ink portrait, flood-fills the exterior white background
    to transparent (preserving interior white face/glasses/cap), crops tightly to the
    character head & ink splatters, and returns a square RGBA image + die-cut dark-mode sticker.
    """
    src = Image.open(img_path).convert("RGBA")
    w, h = src.size
    px = src.load()

    # Exterior flood fill from all 4 borders where pixels are near-white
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

    # Build clean RGBA where exterior background is transparent and interior is solid white/black ink
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    out_px = out.load()
    min_x, min_y, max_x, max_y = w, h, 0, 0

    for y in range(h):
        row_v = visited[y]
        for x in range(w):
            if row_v[x]:
                continue
            r, g, b, a = px[x, y]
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
            min(w, max_x + pad),
            min(h, max_y + pad),
        )
        cropped = out.crop(c_box)

    # Fit into square canvas
    cw, ch = cropped.size
    side = max(cw, ch)
    sq = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    sq.paste(cropped, ((side - cw) // 2, (side - ch) // 2), cropped)
    sq = sq.resize((target_size, target_size), Image.Resampling.LANCZOS)

    # Build smooth organic rounded die-cut white sticker border version (for dark mode / seals / badges, matching NeckBeard)
    alpha = sq.split()[3]
    blurred = alpha.filter(ImageFilter.GaussianBlur(radius=14))
    dilated = blurred.point(lambda p: 255 if p > 5 else 0).filter(ImageFilter.GaussianBlur(radius=1.4))
    sticker = Image.new("RGBA", (target_size, target_size), (0, 0, 0, 0))
    white_layer = Image.new("RGBA", (target_size, target_size), (255, 255, 255, 255))
    sticker.paste(white_layer, (0, 0), dilated)
    sticker.paste(sq, (0, 0), sq)

    # Build pure white-background version (like NeckBeard's logo.png)
    light_bg = Image.new("RGBA", (target_size, target_size), (255, 255, 255, 255))
    light_bg.paste(sq, (0, 0), sq)

    return sq, sticker, light_bg


def build_app_icon_styles(sticker_rgba, clean_rgba):
    """
    Produces 3 application icon & favicon options (512x512 master each):
      1. Style 1 (Die-Cut Sticker Icon): Floating white die-cut character head on transparent background
      2. Style 2 (Dark Terminal App Tile): macOS/iOS rounded squircle (#0b100d) with cyan/emerald border & sticker character
      3. Style 3 (Circular Crew Medallion): High-contrast circular token with cyan/amber ring & oversized character head
    """
    size = 512

    # Style 1: Die-Cut Sticker (transparent background)
    s1 = sticker_rgba.resize((size, size), Image.Resampling.LANCZOS)

    # Style 2: Dark Terminal Squircle App Icon
    s2 = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d2 = ImageDraw.Draw(s2)
    d2.rounded_rectangle((16, 16, size - 16, size - 16), radius=108, fill=(11, 16, 13, 255), outline=(56, 189, 248, 235), width=8)
    d2.rounded_rectangle((28, 28, size - 28, size - 28), radius=96, fill=(16, 26, 29, 255), outline=(245, 158, 11, 110), width=3)
    char_s2 = sticker_rgba.resize((int(size * 0.82), int(size * 0.82)), Image.Resampling.LANCZOS)
    offset2 = (size - char_s2.size[0]) // 2
    s2.paste(char_s2, (offset2, offset2 + 4), char_s2)
    # Status dot in corner
    d2.ellipse((size - 84, size - 84, size - 44, size - 44), fill=(34, 197, 94, 255), outline=(11, 16, 13, 255), width=6)

    # Style 3: Circular Crew Medallion Badge Icon
    s3 = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d3 = ImageDraw.Draw(s3)
    d3.ellipse((16, 16, size - 16, size - 16), fill=(14, 21, 24, 255), outline=(34, 197, 94, 240), width=10)
    d3.ellipse((32, 32, size - 32, size - 32), fill=(18, 28, 34, 255), outline=(56, 189, 248, 160), width=4)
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


def render_hero_banner(clean_rgba):
    """
    Renders the 1760x920 (880px display width) dark-terminal hero banner (assets/hero.png),
    matching NeckBeard/assets/hero.png: emerald/cyan terminal border, tinted character watermark
    behind decomposition/post-mortem code on the left, vertical divider, and PropellerHead
    pillars + quote box + 8-harness strip on the right.
    """
    W, H = 1760, 920
    img = Image.new("RGBA", (W, H), (7, 11, 9, 255))
    d = ImageDraw.Draw(img)

    # Outer rounded terminal frame
    d.rounded_rectangle((4, 4, W - 5, H - 5), radius=34, fill=(8, 12, 10, 255), outline=(34, 197, 94, 210), width=3)

    # Subtle green/cyan watermark of Decomp Danny on the left half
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
                if lum < 128:
                    dst_px[x, y] = (14, 38, 26, 175)
                else:
                    dst_px[x, y] = (28, 86, 56, 95)
    img.paste(wm_tinted, (120, 190), wm_tinted)

    # Vertical divider line
    div_x = 768
    d.line((div_x, 74, div_x, H - 74), fill=(34, 197, 94, 185), width=3)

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
    f_foot = load_mono_font(18, bold=False)

    # Left side: Forward DAG + Reverse Post-Mortem code trace
    d.text((54, 62), "~/propellerhead/v0.1", fill=(108, 128, 116, 255), font=f_path)

    code_lines = [
        ("// 1. Forward Decomp: conflict-free parallel DAG slices", (34, 197, 94, 255)),
        ("export const dag = validateDagSlices([", (196, 212, 202, 255)),
        ('  { id: "S1", files: ["hooks/decomp.js"], dependsOn: [] },', (56, 189, 248, 255)),
        ('  { id: "S2", files: ["hooks/guard.js"],  dependsOn: ["S1"] },', (56, 189, 248, 255)),
        ('  { id: "S3", files: ["hooks/prompt.js"], dependsOn: ["S1"] },', (56, 189, 248, 255)),
        ("]); // disjoint files at depth 1 -> 0 merge collisions", (34, 197, 94, 255)),
        ("", (0, 0, 0, 0)),
        ("// 2. Pre-Mortem at load (.neckbeard.json: 500 req/s)", (34, 197, 94, 255)),
        ("// Guard state-race & partial-write before writing code.", (245, 158, 11, 255)),
        ("const tmp = `${storeFile}.${process.pid}.tmp`;", (196, 212, 202, 255)),
        ("fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });", (196, 212, 202, 255)),
        ("fs.renameSync(tmp, storeFile); // atomic swap, 0 corrupt reads", (245, 158, 11, 255)),
        ("", (0, 0, 0, 0)),
        ("// 3. Post-Mortem Analysis: T0 -> divergence -> root fix", (34, 197, 94, 255)),
        ("// BANNED SYMPTOM TRAP: No empty try/catch around render().", (245, 158, 11, 255)),
        ("export function verifyCausalChain(chain) {", (196, 212, 202, 255)),
        ("  if (!chain.rootMechanism || !chain.symptomTrapRejected) {", (245, 158, 11, 255)),
        ('    throw new Error("Prove T0 root cause & ban symptom trap");', (56, 189, 248, 255)),
        ("  }", (196, 212, 202, 255)),
        ("  return scanSiblingVariants(chain, architecture.flows);", (34, 197, 94, 255)),
        ("}", (196, 212, 202, 255)),
    ]
    cy = 122
    for text, col in code_lines:
        if text:
            d.text((54, cy), text, fill=col, font=f_code)
        cy += 34

    # Right side: Headline & 4 Value Pillars
    rx = 816
    d.ellipse((rx, 112, rx + 18, 112 + 18), fill=(34, 197, 94, 255))
    d.text((rx + 30, 109), "SYSTEMS-DECOMPOSER & POST-MORTEM MODE", fill=(180, 196, 186, 255), font=f_mode)
    d.text((rx, 154), "PropellerHead", fill=(244, 247, 245, 255), font=f_h1)

    d.text((rx, 274), "You name the feature or the bug. He slices monoliths into", fill=(196, 212, 202, 255), font=f_lead)
    d.text((rx, 310), "conflict-free work units and fixes failures at the true root.", fill=(196, 212, 202, 255), font=f_lead)

    pillars = [
        ("Atomic DAG", (34, 197, 94, 255), "disjoint file scope", "0 merge collisions", rx),
        ("Pre-Mortem", (56, 189, 248, 255), "tested at your load", "races caught early", rx + 228),
        ("Root-Proven", (245, 158, 11, 255), "T0 causal chain", "0 symptom patches", rx + 456),
        ("Immunized", (244, 247, 245, 255), "sibling flows swept", "invariant locked", rx + 684),
    ]
    for title, col, l1, l2, px in pillars:
        d.text((px, 424), title, fill=col, font=f_col_hdr)
        d.text((px, 480), l1, fill=(156, 172, 162, 255), font=f_col_sub)
        d.text((px, 506), l2, fill=(156, 172, 162, 255), font=f_col_sub)

    # Callout quote box
    d.rounded_rectangle((rx, 578, W - 52, 772), radius=18, fill=(12, 20, 15, 255), outline=(34, 197, 94, 190), width=2)
    d.text((rx + 28, 606), '"Zero tangled monoliths. Zero band-aid symptom patches."', fill=(244, 247, 245, 255), font=f_box_b)
    d.text((rx + 28, 652), "Ban the downstream try/catch. Fix the upstream state transition once.", fill=(34, 197, 94, 255), font=f_box_g)
    d.text((rx + 28, 694), "Persists DAG slices, pre-mortems, causal chains & invariants (.propellerhead.json)", fill=(176, 190, 182, 255), font=f_box_m)
    d.text((rx + 28, 724), "and coordinates seamlessly with RainMaker, NeckBeard, Hipster & EdgeLord.", fill=(176, 190, 182, 255), font=f_box_m)

    d.text((rx, 816), "Claude Code · Codex · Copilot · Antigravity · Gemini CLI · Grok · Pi · OpenCode", fill=(120, 136, 126, 255), font=f_foot)
    return img


def render_repo_badge(sticker_rgba, variant=1):

    """
    Renders 2x retina (936x56 -> 468x28 display) GitHub repo / README pill badge with embedded character portrait,
    matching NeckBeard's exact badge.png aesthetic.
    """
    W, H = 936, 56
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    if variant == 1:
        # Variant 1: Project Attestation (Clean Boundaries · Failure-Tested · Root-Cause Fixed)
        border_col = (34, 197, 94, 180)
        left_bg = (11, 16, 13, 255)
        right_bg = (19, 31, 24, 255)
        dot_col = (56, 189, 248, 255)
        t1, c1 = "✓ CLEAN BOUNDARIES", (34, 197, 94, 255)
        t2, c2 = "FAILURE-TESTED", (56, 189, 248, 255)
        t3, c3 = "ROOT-CAUSE FIXED", (245, 158, 11, 255)
    elif variant == 2:
        # Variant 2: Project Attestation (Modular Code · Stress-Tested · 0 Symptom Patches)
        border_col = (56, 189, 248, 200)
        left_bg = (10, 15, 20, 255)
        right_bg = (16, 26, 35, 255)
        dot_col = (245, 158, 11, 255)
        t1, c1 = "✓ MODULAR CODE", (34, 197, 94, 255)
        t2, c2 = "STRESS-TESTED", (56, 189, 248, 255)
        t3, c3 = "0 SYMPTOM PATCHES", (245, 158, 11, 255)
    else:
        # Variant 3: Project Attestation (Cleanly Sliced · Fault-Hardened · Fixed at the Root)
        border_col = (245, 158, 11, 200)
        left_bg = (16, 14, 10, 255)
        right_bg = (26, 22, 14, 255)
        dot_col = (34, 197, 94, 255)
        t1, c1 = "✓ CLEANLY SLICED", (34, 197, 94, 255)
        t2, c2 = "FAULT-HARDENED", (56, 189, 248, 255)
        t3, c3 = "FIXED AT THE ROOT", (245, 158, 11, 255)

    split_x = 278
    d.rounded_rectangle((1, 1, W - 2, H - 2), radius=12, fill=left_bg, outline=border_col, width=2)
    d.rounded_rectangle((split_x, 2, W - 3, H - 3), radius=10, fill=right_bg)
    d.rectangle((split_x, 2, split_x + 12, H - 3), fill=right_bg)
    d.line((split_x, 2, split_x, H - 2), fill=border_col, width=2)

    # Paste mini character portrait on left
    mini = sticker_rgba.resize((46, 46), Image.Resampling.LANCZOS)
    img.paste(mini, (12, 5), mini)
    d.ellipse((46, 37, 56, 47), fill=dot_col)

    font_title = load_mono_font(22, bold=True)
    font_item = load_mono_font(18, bold=True)

    d.text((68, 16), "PROPELLERHEAD", fill=(238, 242, 239, 255), font=font_title)

    x_cursor = split_x + 18
    for idx, (label, col) in enumerate(((t1, c1), (t2, c2), (t3, c3))):
        d.text((x_cursor, 18), label, fill=col, font=font_item)
        bbox = d.textbbox((x_cursor, 18), label, font=font_item)
        x_cursor = bbox[2] + 12
        if idx < 2:
            d.text((x_cursor, 18), "·", fill=(148, 163, 155, 255), font=font_item)
            x_cursor += 15

    return img


def render_repo_seal(sticker_rgba, variant=1):
    """
    Renders the Planned & Stress-Tested with PropellerHead verification seal card (660x316),
    grounded in clear, non-technical human value matching NeckBeard's seal.png layout.
    """
    W, H = 660, 316
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    if variant == 1:
        outer_stroke = (34, 197, 94, 255)
        header_bg = (19, 31, 24, 255)
        header_col = (34, 197, 94, 255)
        dot_col = (56, 189, 248, 255)
        headline = "SYSTEMS-DECOMPOSER VERIFIED"
        bullets = [
            "✓ Clean Module Boundaries: isolated slices, 0 tangled files",
            "✓ Failure-Tested Design: race, load & crash paths guarded",
            "✓ Root-Cause Fixed: solved at the source, 0 symptom patches",
            "✓ Repo-Wide Cleared: sibling bug variants swept & locked",
        ]
        pill_text = "VERIFIED: CLEAN BOUNDARIES · FAILURE-TESTED · ROOT-FIXED"
        footer_text = "· Every change sliced clean; every failure fixed at the root"
    elif variant == 2:
        outer_stroke = (56, 189, 248, 255)
        header_bg = (16, 27, 34, 255)
        header_col = (56, 189, 248, 255)
        dot_col = (245, 158, 11, 255)
        headline = "ARCHITECTURE & POST-MORTEM VERIFIED"
        bullets = [
            "✓ Modular Codebase: single-owner slices, 0 merge collisions",
            "✓ Stress-Tested Upfront: edge & concurrency hazards guarded",
            "✓ Zero Symptom Patches: true root fixes, 0 masked crashes",
            "✓ Regression Locked: permanent invariants backed by tests",
        ]
        pill_text = "VERIFIED: MODULAR · STRESS-TESTED · 0 SYMPTOM PATCHES"
        footer_text = "· No monolith diffs. No band-aid patches. Verified at the root."
    else:
        outer_stroke = (245, 158, 11, 255)
        header_bg = (26, 22, 14, 255)
        header_col = (245, 158, 11, 255)
        dot_col = (34, 197, 94, 255)
        headline = "ROOT-CAUSE & ARCHITECTURE VERIFIED"
        bullets = [
            "✓ Cleanly Sliced Changes: disjoint file scope, 0 sprawl",
            "✓ Fault-Hardened Paths: partial writes & races eliminated",
            "✓ Fixed at the Root: causal chain proven, 0 band-aid code",
            "✓ Variant-Free Repo: matching flaws cleared across all flows",
        ]
        pill_text = "VERIFIED: CLEANLY SLICED · FAULT-HARDENED · ROOT-FIXED"
        footer_text = "· Survived pre-mortem & post-mortem verification before shipping"

    d.rounded_rectangle((3, 3, W - 4, H - 4), radius=22, fill=(10, 14, 12, 255), outline=outer_stroke, width=3)
    d.rounded_rectangle((11, 11, W - 12, H - 12), radius=16, fill=(14, 20, 17, 255), outline=(245, 158, 11, 100), width=2)
    d.rounded_rectangle((15, 15, W - 16, 60), radius=12, fill=header_bg)

    f_hdr = load_mono_font(18, bold=True)
    f_sub = load_mono_font(19, bold=True)
    f_body = load_mono_font(12, bold=False)
    f_pill = load_mono_font(12, bold=True)
    f_foot = load_mono_font(12, bold=True)

    d.text((28, 27), "★  DECOMPOSED & VERIFIED WITH PROPELLERHEAD  ★", fill=header_col, font=f_hdr)
    d.ellipse((W - 48, 28, W - 28, 48), fill=dot_col)

    # Paste large character sticker on left (matching NeckBeard seal.png)
    portrait = sticker_rgba.resize((152, 152), Image.Resampling.LANCZOS)
    img.paste(portrait, (20, 78), portrait)

    d.text((184, 76), headline, fill=(238, 242, 239, 255), font=f_sub)

    y = 108
    for b in bullets:
        d.text((184, y), b, fill=(196, 212, 202, 255), font=f_body)
        y += 26

    d.rounded_rectangle((184, 216, W - 26, 252), radius=8, fill=(24, 28, 18, 255), outline=(245, 158, 11, 230), width=2)
    d.text((196, 227), pill_text, fill=(245, 158, 11, 255), font=f_pill)

    d.line((24, 270, W - 24, 270), fill=(56, 189, 248, 90), width=1)
    d.text((28, 282), "PropellerHead", fill=(56, 189, 248, 255), font=f_foot)
    d.text((146, 282), footer_text, fill=(142, 154, 146, 255), font=f_body)

    return img


def embed_png_in_svg(png_path, svg_path, width, height, view_w, view_h, title, aria):
    with open(png_path, "rb") as f:
        b64 = base64.b64encode(f.read()).decode("ascii")
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {view_w} {view_h}" role="img" aria-label="{aria}">\n'
        f"  <title>{title}</title>\n"
        f'  <image href="data:image/png;base64,{b64}" x="0" y="0" width="{view_w}" height="{view_h}"/>\n'
        f"</svg>\n"
    )
    with open(svg_path, "w", encoding="utf-8") as f:
        f.write(svg)


def build_character_comparison_sheet(processed_options):
    """
    Creates a 2x2 visual comparison sheet showing all 4 character options on both light and dark cards.
    """
    card_w, card_h = 620, 420
    sheet = Image.new("RGBA", (card_w * 2 + 48, card_h * 2 + 110), (13, 18, 15, 255))
    d = ImageDraw.Draw(sheet)
    f_header = load_mono_font(24, bold=True)
    f_title = load_mono_font(18, bold=True)
    f_sub = load_mono_font(13, bold=False)

    d.text((24, 20), "PROPELLERHEAD CHARACTER / HERO OPTIONS (NeckBeard Ink & Stipple Style)", fill=(238, 242, 239, 255), font=f_header)
    d.text((24, 52), "Each option includes light-mode (logo.png), dark-mode die-cut sticker (logo-dark.png), favicon.ico, app icons & badges", fill=(56, 189, 248, 255), font=f_sub)

    positions = [(16, 86), (card_w + 32, 86), (16, card_h + 98), (card_w + 32, card_h + 98)]
    for idx, item in enumerate(processed_options[:4]):
        x0, y0 = positions[idx]
        d.rounded_rectangle((x0, y0, x0 + card_w, y0 + card_h), radius=16, fill=(20, 27, 23, 255), outline=(56, 189, 248, 160), width=2)
        d.text((x0 + 18, y0 + 14), item["title"], fill=(34, 197, 94, 255), font=f_title)
        d.text((x0 + 18, y0 + 40), item["subtitle"], fill=(196, 212, 202, 255), font=f_sub)

        # Left sub-panel: pure white background (like GitHub light mode)
        d.rounded_rectangle((x0 + 18, y0 + 70, x0 + 300, y0 + card_h - 18), radius=12, fill=(255, 255, 255, 255))
        light_thumb = item["light"].resize((260, 260), Image.Resampling.LANCZOS)
        sheet.paste(light_thumb, (x0 + 29, y0 + 86), light_thumb)
        d.text((x0 + 95, y0 + card_h - 42), "Light Mode (logo.png)", fill=(40, 48, 44, 255), font=f_sub)

        # Right sub-panel: dark terminal background (like GitHub dark mode / seal)
        d.rounded_rectangle((x0 + 318, y0 + 70, x0 + card_w - 18, y0 + card_h - 18), radius=12, fill=(10, 14, 12, 255), outline=(34, 197, 94, 90), width=1)
        dark_thumb = item["sticker"].resize((260, 260), Image.Resampling.LANCZOS)
        sheet.paste(dark_thumb, (x0 + 329, y0 + 86), dark_thumb)
        d.text((x0 + 372, y0 + card_h - 42), "Dark Sticker (logo-dark.png)", fill=(196, 212, 202, 255), font=f_sub)

    out_path = os.path.join(OPTIONS, "character-options-sheet.png")
    sheet.save(out_path, "PNG")
    return out_path


def build_icons_and_badges_sheet(s1, s2, s3, b1, b2, b3, seal1, seal2):
    """
    Creates a visual showcase sheet for the 3 App Icon / Favicon options and 3 GitHub Badge & Seal options.
    """
    W, H = 1288, 760
    sheet = Image.new("RGBA", (W, H), (13, 18, 15, 255))
    d = ImageDraw.Draw(sheet)
    f_hdr = load_mono_font(22, bold=True)
    f_title = load_mono_font(16, bold=True)
    f_sub = load_mono_font(13, bold=False)

    d.text((24, 18), "APP ICON / FAVICON.ICO OPTIONS  &  GITHUB REPO / README BADGE OPTIONS", fill=(238, 242, 239, 255), font=f_hdr)

    # Top row: 3 App Icon / Favicon styles
    icon_cards = [
        ("Icon Style 1: Die-Cut Sticker", "Transparent bg + white sticker outline (.ico & PNGs)", s1),
        ("Icon Style 2: Dark Terminal Squircle", "Dark tile (#0b100d) + cyan border + emerald dot", s2),
        ("Icon Style 3: Circular Crew Medallion", "Circular avatar token for GitHub, Slack & browser", s3),
    ]
    for idx, (title, sub, icon_img) in enumerate(icon_cards):
        x0 = 24 + idx * 418
        y0 = 58
        d.rounded_rectangle((x0, y0, x0 + 402, y0 + 250), radius=14, fill=(20, 27, 23, 255), outline=(56, 189, 248, 140), width=2)
        d.text((x0 + 16, y0 + 12), title, fill=(34, 197, 94, 255), font=f_title)
        d.text((x0 + 16, y0 + 36), sub, fill=(196, 212, 202, 255), font=f_sub)
        for sz_idx, (disp_sz, label) in enumerate(((140, "512px / 256px"), (72, "64px"), (36, "32px"), (20, "16px .ico"))):
            thumb = icon_img.resize((disp_sz, disp_sz), Image.Resampling.LANCZOS)
            px_x = x0 + 20 + (0 if sz_idx == 0 else 155 + (sz_idx - 1) * 82)
            px_y = y0 + 72 + (140 - disp_sz) // 2
            sheet.paste(thumb, (px_x, px_y), thumb)
            d.text((px_x, y0 + 220), label, fill=(148, 163, 155, 255), font=f_sub)

    # Bottom-left: 3 GitHub Pill Badge variants
    d.rounded_rectangle((24, 326, 636, 740), radius=14, fill=(20, 27, 23, 255), outline=(34, 197, 94, 140), width=2)
    d.text((40, 342), "GitHub Repo / README Pill Badges (badge.svg & badge.png)", fill=(34, 197, 94, 255), font=f_title)
    badge_rows = [
        ("Attestation 1 (Clean Boundaries · Failure-Tested · Root-Cause Fixed):", b1),
        ("Attestation 2 (Modular Code · Stress-Tested · 0 Symptom Patches):", b2),
        ("Attestation 3 (Cleanly Sliced · Fault-Hardened · Fixed at the Root):", b3),
    ]
    by = 382
    for label, b_img in badge_rows:
        d.text((40, by), label, fill=(196, 212, 202, 255), font=f_sub)
        b_thumb = b_img.resize((560, 34), Image.Resampling.LANCZOS)
        sheet.paste(b_thumb, (40, by + 24), b_thumb)
        by += 112

    # Bottom-right: Verification Seal cards
    d.rounded_rectangle((654, 326, 1264, 740), radius=14, fill=(20, 27, 23, 255), outline=(245, 158, 11, 140), width=2)
    d.text((670, 342), "GitHub Repo Verification Seals (seal.svg & seal.png)", fill=(245, 158, 11, 255), font=f_title)
    s1_thumb = seal1.resize((280, 134), Image.Resampling.LANCZOS)
    s2_thumb = seal2.resize((280, 134), Image.Resampling.LANCZOS)
    d.text((670, 374), "Seal Option 1 (Emerald Crew Frame)", fill=(196, 212, 202, 255), font=f_sub)
    sheet.paste(s1_thumb, (670, 398), s1_thumb)
    d.text((968, 374), "Seal Option 2 (Cyan Blueprint Frame)", fill=(196, 212, 202, 255), font=f_sub)
    sheet.paste(s2_thumb, (968, 398), s2_thumb)

    # Also show full-size Seal Option 1 preview at bottom right
    s_large = seal1.resize((420, 201), Image.Resampling.LANCZOS)
    sheet.paste(s_large, (760, 534), s_large)

    out_path = os.path.join(OPTIONS, "icons-and-badges-options-sheet.png")
    sheet.save(out_path, "PNG")
    return out_path


def main():
    os.makedirs(OPTIONS, exist_ok=True)
    raw_specs = [
        ("option-b-backwards", "option-b-danny-backwards-cap.png", "Selected Danny (Option B): Backwards Snapback Propeller Cap", "Snapback strap in front + bill in back + pencil behind ear + spinning propeller"),
        ("option-d-feminine", "option-d-dani-feminine-hat.png", "Selected Dani (Option D2): Feminine Newsboy Propeller Hat", "Tilted newsboy/beret propeller cap with ribbon bow + cat-eye horn-rims"),
        ("option-d-classic", "option-d-dani-commander.png", "Selected Dani (Option D1): Classic Paneled Propeller Beanie", "Original paneled propeller beanie over wavy hair + horn-rimmed glasses"),
        ("option-a", "option-a-danny-classic.png", "Archive Option A: Decomp Danny (Classic Beanie)", "Ribbed-cuff paneled propeller beanie + rectangular horn-rims"),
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

    # Use Option B (Backwards Propeller Cap Danny) as the primary default in assets/
    default_choice = processed[0]
    if len(sys.argv) > 1:
        wanted = sys.argv[1].lower()
        for item in processed:
            if wanted in item["key"]:
                default_choice = item
                break

    default_choice["light"].save(os.path.join(ASSETS, "logo.png"), "PNG")
    default_choice["sticker"].save(os.path.join(ASSETS, "logo-dark.png"), "PNG")
    hero_banner = render_hero_banner(default_choice["clean"])
    hero_banner.save(os.path.join(ASSETS, "hero.png"), "PNG")
    hero_banner.convert("RGB").save(os.path.join(ASSETS, "hero.jpg"), "JPEG", quality=95)

    # Also save Selected Decomp Dani (Option D2 Feminine Hat) as first-class persona assets in assets/
    dani_choice = next((x for x in processed if x["key"] == "option-d-feminine"), None)
    if dani_choice:
        dani_choice["light"].save(os.path.join(ASSETS, "logo-dani.png"), "PNG")
        dani_choice["sticker"].save(os.path.join(ASSETS, "logo-dani-dark.png"), "PNG")
        render_repo_badge(dani_choice["sticker"], variant=1).save(os.path.join(ASSETS, "badge-dani.png"), "PNG")
        render_repo_seal(dani_choice["sticker"], variant=1).save(os.path.join(ASSETS, "seal-dani.png"), "PNG")

    # Build 3 App Icon & Favicon styles
    s1, s2, s3 = build_app_icon_styles(default_choice["sticker"], default_choice["clean"])
    save_icon_pack(s1, os.path.join(OPTIONS, "icons-style-1-sticker"))
    save_icon_pack(s2, os.path.join(OPTIONS, "icons-style-2-terminal"))
    save_icon_pack(s3, os.path.join(OPTIONS, "icons-style-3-medallion"))

    # Copy default icon pack (Style 1 die-cut sticker + Style 2 app icon) to root assets/
    save_icon_pack(s1, ASSETS)
    s2.save(os.path.join(ASSETS, "app-icon.png"), "PNG")

    # Build 3 Badge variants & 2 Seal variants
    b1 = render_repo_badge(default_choice["sticker"], variant=1)
    b2 = render_repo_badge(default_choice["sticker"], variant=2)
    b3 = render_repo_badge(default_choice["sticker"], variant=3)
    b1.save(os.path.join(OPTIONS, "badge-option-1.png"), "PNG")
    b2.save(os.path.join(OPTIONS, "badge-option-2.png"), "PNG")
    b3.save(os.path.join(OPTIONS, "badge-option-3.png"), "PNG")
    b1.save(os.path.join(ASSETS, "badge.png"), "PNG")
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

    seal1 = render_repo_seal(default_choice["sticker"], variant=1)
    seal2 = render_repo_seal(default_choice["sticker"], variant=2)
    seal3 = render_repo_seal(default_choice["sticker"], variant=3)
    seal1.save(os.path.join(OPTIONS, "seal-option-1.png"), "PNG")
    seal2.save(os.path.join(OPTIONS, "seal-option-2.png"), "PNG")
    seal3.save(os.path.join(OPTIONS, "seal-option-3.png"), "PNG")
    seal1.save(os.path.join(ASSETS, "seal.png"), "PNG")
    embed_png_in_svg(
        os.path.join(ASSETS, "seal.png"),
        os.path.join(ASSETS, "seal.svg"),
        380,
        182,
        660,
        316,
        "Decomposed &amp; Verified with PropellerHead — Clean Boundaries · Failure-Tested · Root-Cause Fixed",
        "Decomposed and Verified with PropellerHead: Clean Module Boundaries, Failure-Tested Design, Root-Cause Fixed, Repo-Wide Cleared",
    )

    build_icons_and_badges_sheet(s1, s2, s3, b1, b2, b3, seal1, seal2)
    print(f"Successfully generated all options and active assets using {default_choice['key']}.")


if __name__ == "__main__":
    main()
