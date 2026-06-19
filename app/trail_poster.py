#!/usr/bin/env python3
"""
trail_poster.py — Generate a topographic/survey-style trail running poster
from a photo + a transparent Strava route overlay PNG.

Usage:
    python trail_poster.py \\
        --photo run.jpg \\
        --route route.png \\
        --title "SOARING EAGLE" \\
        --location "SAMMAMISH · WA · 47.6062° N · 122.0356° W" \\
        --distance "13.42 MI" --time "2H 20M" \\
        --pace "10:26 /MI" --elev "1,257 FT" \\
        --output poster.jpg

Segmentation (cuts the runner out so the route passes behind them):
    --segment rembg     (default; best quality, requires `pip install rembg`)
    --segment grabcut   (no model needed, but requires --bbox x,y,w,h)
    --segment none      (route is drawn over the runner)
"""
import argparse
import os
import sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageEnhance, ImageFont
import cv2


# ============================================================================
# DESIGN TOKENS — tweak these to change the look
# ============================================================================
LINE_COLOR_RGB     = (255, 255, 255)   # route line color
PHOTO_SATURATION   = 0.78              # <1.0 desaturates
PHOTO_CONTRAST     = 1.18              # >1.0 boosts contrast
PHOTO_BRIGHTNESS   = 0.88              # <1.0 darkens

ROUTE_WIDTH_FRAC   = 0.72              # route width as fraction of canvas width
ROUTE_TOP_FRAC     = 0.095             # route top y as fraction of canvas height
LINE_DILATION_PX   = 9                 # how much to thicken the route line (odd kernel)
LINE_OUTLINE_PX    = 15                # dark outline thickness around route

# Topographic echo rings (offsets in pixels from the route at 2560-px-wide canvas;
# the script scales these proportionally to your photo's actual width).
ECHO_OFFSETS       = [45, 105, 180, 270, 380]
ECHO_OPACITIES     = [0.85, 0.65, 0.48, 0.32, 0.20]
ECHO_HALFTHICK     = 2.5

FOOTER_BAND_FRAC   = 0.835             # top edge of solid dark footer (fraction of H)
FOOTER_BG          = (6, 9, 7)         # dark band color

REF_WIDTH          = 2560              # the image width these tokens were tuned for
                                       # — sizes will scale relative to this


# ============================================================================
def scaled(value, w):
    """Scale a design-token pixel value to the actual canvas width."""
    return max(1, int(round(value * (w / REF_WIDTH))))


def load_font(size, bold=True, mono=False):
    """Find a usable system font."""
    candidates = []
    if mono:
        candidates = [
            '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf',
            '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
            '/System/Library/Fonts/Menlo.ttc',
            'C:/Windows/Fonts/consolab.ttf',
        ]
    elif bold:
        candidates = [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
            'C:/Windows/Fonts/arialbd.ttf',
        ]
    else:
        candidates = [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
            'C:/Windows/Fonts/arial.ttf',
        ]
    for p in candidates:
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            continue
    return ImageFont.load_default()


# ----------------------------------------------------------------------------
# Runner segmentation
# ----------------------------------------------------------------------------
def segment_runner_rembg(photo_path, H, W):
    """Use rembg (pretrained model) to extract the runner. Returns soft mask in [0,1]."""
    from rembg import remove
    inp = Image.open(photo_path).convert('RGB')
    out = remove(inp)  # RGBA
    alpha = np.array(out)[:, :, 3].astype(np.float32) / 255.0
    if alpha.shape != (H, W):
        alpha = cv2.resize(alpha, (W, H), interpolation=cv2.INTER_LINEAR)
    # Slight feather for clean compositing
    alpha = cv2.GaussianBlur(alpha, (5, 5), 0)
    return alpha


def segment_runner_grabcut(photo_path, bbox, H, W):
    """GrabCut with a user-supplied bbox (x, y, w, h). Returns soft mask in [0,1]."""
    img = cv2.imread(photo_path)
    if img.shape[:2] != (H, W):
        img = cv2.resize(img, (W, H))
    mask = np.zeros(img.shape[:2], np.uint8)
    bgd = np.zeros((1, 65), np.float64)
    fgd = np.zeros((1, 65), np.float64)
    cv2.grabCut(img, mask, bbox, bgd, fgd, 6, cv2.GC_INIT_WITH_RECT)
    binmask = np.where((mask == 1) | (mask == 3), 255, 0).astype(np.uint8)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))
    binmask = cv2.morphologyEx(binmask, cv2.MORPH_CLOSE, k)
    binmask = cv2.morphologyEx(binmask, cv2.MORPH_OPEN, k)
    # Keep largest connected component
    n, labels, stats, _ = cv2.connectedComponentsWithStats(binmask, 8)
    if n > 1:
        largest = 1 + np.argmax(stats[1:, cv2.CC_STAT_AREA])
        binmask = np.where(labels == largest, 255, 0).astype(np.uint8)
    binmask = cv2.dilate(binmask, np.ones((5, 5), np.uint8), iterations=1)
    binmask = cv2.GaussianBlur(binmask, (11, 11), 0)
    return binmask.astype(np.float32) / 255.0


# ----------------------------------------------------------------------------
# Route overlay prep
# ----------------------------------------------------------------------------
def prep_route(overlay_path, target_w):
    """Load the Strava overlay PNG, strip any embedded stats footer, return a
    re-sized PIL RGBA image of just the colored route."""
    src = Image.open(overlay_path).convert('RGBA')
    arr = np.array(src)
    alpha = arr[:, :, 3]

    # The Strava share PNG often includes a stats footer beneath the route,
    # separated by a vertical gap. Find that gap and drop everything below.
    nonzero_rows = np.where(alpha.sum(axis=1) > 0)[0]
    if len(nonzero_rows) == 0:
        raise ValueError("Overlay PNG has no opaque pixels.")
    diffs = np.diff(nonzero_rows)
    gap_idxs = np.where(diffs > 30)[0]
    last_row = nonzero_rows[gap_idxs[0]] if len(gap_idxs) > 0 else nonzero_rows[-1]
    arr[last_row + 1:, :, 3] = 0

    img = Image.fromarray(arr)
    a = np.array(img)[:, :, 3]
    ys, xs = np.where(a > 30)
    if len(xs) == 0:
        raise ValueError("Route overlay has no visible route after cropping its footer.")
    x0, x1, y0, y1 = xs.min(), xs.max(), ys.min(), ys.max()
    route = img.crop((x0, y0, x1 + 1, y1 + 1))

    rw, rh = route.size
    scale = target_w / rw
    new_w, new_h = int(rw * scale), int(rh * scale)
    return route.resize((new_w, new_h), Image.LANCZOS)


# ----------------------------------------------------------------------------
# Main composition
# ----------------------------------------------------------------------------
def build_poster(args):
    photo = Image.open(args.photo).convert('RGB')
    W, H = photo.size

    # --- cinematic treatment ---
    photo = ImageEnhance.Color(photo).enhance(PHOTO_SATURATION)
    photo = ImageEnhance.Contrast(photo).enhance(PHOTO_CONTRAST)
    photo = ImageEnhance.Brightness(photo).enhance(PHOTO_BRIGHTNESS)

    # Soft darken near the top to make the masthead readable
    top_fade = Image.new('L', (1, H), 0)
    px = top_fade.load()
    fade_end = int(H * 0.16)
    for y in range(fade_end):
        t = 1.0 - y / fade_end
        px[0, y] = int(120 * (t ** 1.3))
    top_fade = top_fade.resize((W, H))
    dark = Image.new('RGB', (W, H), (2, 5, 4))
    photo = Image.composite(dark, photo, top_fade)

    # Solid footer band — clean stage for the stats grid
    footer_top = int(H * FOOTER_BAND_FRAC)
    ImageDraw.Draw(photo).rectangle([0, footer_top, W, H], fill=FOOTER_BG)

    # --- segment the runner ---
    if args.segment == 'rembg':
        try:
            mask = segment_runner_rembg(args.photo, H, W)
        except Exception as e:
            print(f"rembg failed ({e}). Install with `pip install rembg`, or "
                  f"use --segment grabcut --bbox x,y,w,h", file=sys.stderr)
            sys.exit(1)
    elif args.segment == 'grabcut':
        if not args.bbox:
            print("--segment grabcut requires --bbox x,y,w,h", file=sys.stderr)
            sys.exit(1)
        parts = args.bbox.split(',')
        if len(parts) != 4:
            print("--bbox must be 'x,y,w,h' (4 integers)", file=sys.stderr)
            sys.exit(1)
        try:
            bbox = tuple(int(v) for v in parts)
        except ValueError:
            print("--bbox values must be integers", file=sys.stderr)
            sys.exit(1)
        mask = segment_runner_grabcut(args.photo, bbox, H, W)
    else:  # 'none'
        mask = np.zeros((H, W), np.float32)

    # --- prepare route ---
    target_w = int(W * ROUTE_WIDTH_FRAC)
    route = prep_route(args.route, target_w)
    rw, rh = route.size
    rx = (W - rw) // 2
    ry = int(H * ROUTE_TOP_FRAC)

    # Route alpha → thicken and build a dark outline
    route_alpha = np.array(route.split()[3])
    dil = scaled(LINE_DILATION_PX, W)
    if dil % 2 == 0:
        dil += 1
    thick_alpha = cv2.dilate(route_alpha,
                             cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (dil, dil)))
    outl_k = scaled(LINE_OUTLINE_PX, W)
    if outl_k % 2 == 0:
        outl_k += 1
    outline_alpha = cv2.dilate(thick_alpha,
                               cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (outl_k, outl_k)))
    outline_only = np.clip(outline_alpha.astype(np.int16) - thick_alpha.astype(np.int16),
                           0, 255).astype(np.uint8)

    # Place onto full canvas
    def place(local):
        # Clip to the canvas so an over-tall/wide scaled route can't overflow the
        # destination slice (NumPy would raise a broadcast error otherwise).
        c = np.zeros((H, W), np.uint8)
        ch = min(rh, H - ry)
        cw = min(rw, W - rx)
        if ch > 0 and cw > 0:
            c[ry:ry + ch, rx:rx + cw] = local[:ch, :cw]
        return c

    thick_canvas = place(thick_alpha)
    outline_canvas = place(outline_only)

    # --- composite ---
    photo_arr = np.array(photo).astype(np.float32) / 255.0
    pre_route = photo_arr.copy()
    line_rgb = np.ones_like(photo_arr) * (np.array(LINE_COLOR_RGB, np.float32) / 255.0)

    # Topographic echo rings via distance transform
    inverted = 255 - thick_canvas
    dist = cv2.distanceTransform(inverted, cv2.DIST_L2, 5)
    for d_off, op in zip(ECHO_OFFSETS, ECHO_OPACITIES):
        d_target = scaled(d_off, W)
        ht = max(1.0, ECHO_HALFTHICK * (W / REF_WIDTH))
        shadow = (dist > d_target - ht - 2) & (dist < d_target + ht + 2)
        sa = shadow.astype(np.float32) * op * 0.55
        photo_arr = np.zeros_like(photo_arr) * sa[..., None] + photo_arr * (1.0 - sa[..., None])
        ring = (dist > d_target - ht) & (dist < d_target + ht)
        a = ring.astype(np.float32) * op
        photo_arr = line_rgb * a[..., None] + photo_arr * (1.0 - a[..., None])

    # Dark outline + main white route line
    oa = outline_canvas.astype(np.float32) / 255.0 * 0.60
    photo_arr = np.zeros_like(photo_arr) * oa[..., None] + photo_arr * (1.0 - oa[..., None])
    la = thick_canvas.astype(np.float32) / 255.0
    photo_arr = line_rgb * la[..., None] + photo_arr * (1.0 - la[..., None])

    # Cut the runner cleanly back in
    m = mask[..., None]
    photo_arr = m * pre_route + (1.0 - m) * photo_arr

    canvas = Image.fromarray(np.clip(photo_arr * 255.0, 0, 255).astype(np.uint8))

    # --- typography & geometric overlay ---
    add_overlay(canvas, args, W, H, footer_top)

    return canvas


def add_overlay(canvas, args, W, H, footer_top):
    """Draw masthead, crosshairs, N arrow, footer stats grid."""
    draw = ImageDraw.Draw(canvas)
    margin = scaled(80, W)

    # ---- masthead ----
    mast_top = scaled(108, W) if H < W else int(H * 0.028)
    hairline_w = scaled(2, W)
    thick_rule_w = scaled(10, W)
    title_font = load_font(scaled(135, W))
    sub_font = load_font(scaled(36, W), mono=True)

    def draw_text_spaced(xy, text, font, fill, tracking=0):
        x, y = xy
        for ch in text:
            draw.text((x, y), ch, font=font, fill=fill)
            bb = draw.textbbox((0, 0), ch, font=font)
            x += (bb[2] - bb[0]) + tracking

    def text_width_spaced(text, font, tracking=0):
        total = 0
        for ch in text:
            bb = draw.textbbox((0, 0), ch, font=font)
            total += (bb[2] - bb[0]) + tracking
        return total - tracking if text else 0

    draw.rectangle([margin, mast_top, W - margin, mast_top + hairline_w], fill=(255, 255, 255))
    thick1_y = mast_top + scaled(16, W)
    draw.rectangle([margin, thick1_y, W - margin, thick1_y + thick_rule_w], fill=(255, 255, 255))

    title = args.title.upper()
    title_tracking = scaled(24, W)
    tw = text_width_spaced(title, title_font, title_tracking)
    ty = thick1_y + scaled(38, W)
    draw_text_spaced(((W - tw) // 2, ty), title, title_font, (255, 255, 255), title_tracking)

    tb = draw.textbbox((0, 0), 'A', font=title_font)
    title_h = tb[3] - tb[1]
    thick2_y = ty + title_h + scaled(35, W)
    draw.rectangle([margin, thick2_y, W - margin, thick2_y + thick_rule_w], fill=(255, 255, 255))
    draw.rectangle([margin, thick2_y + scaled(24, W), W - margin,
                    thick2_y + scaled(24, W) + hairline_w], fill=(255, 255, 255))

    sub = args.location
    sub_tracking = scaled(4, W)
    sw = text_width_spaced(sub, sub_font, sub_tracking)
    draw_text_spaced(((W - sw) // 2, thick2_y + scaled(48, W)), sub, sub_font,
                     (230, 230, 230), sub_tracking)

    # ---- corner crosshairs ----
    def crosshair(cx, cy, size=42, thickness=3, gap=10):
        s = scaled(size, W); t = max(1, scaled(thickness, W)); g = scaled(gap, W)
        draw.rectangle([cx - s, cy - t // 2, cx - g, cy + t // 2 + 1], fill=(255, 255, 255))
        draw.rectangle([cx + g, cy - t // 2, cx + s, cy + t // 2 + 1], fill=(255, 255, 255))
        draw.rectangle([cx - t // 2, cy - s, cx + t // 2 + 1, cy - g], fill=(255, 255, 255))
        draw.rectangle([cx - t // 2, cy + g, cx + t // 2 + 1, cy + s], fill=(255, 255, 255))
        r = max(1, scaled(3, W))
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(255, 255, 255))

    inset = scaled(90, W)
    for cx, cy in [(inset, int(H * 0.18)), (W - inset, int(H * 0.18)),
                   (inset, int(H * 0.82)), (W - inset, int(H * 0.82))]:
        crosshair(cx, cy)

    gridlabel_font = load_font(scaled(26, W), mono=True)
    for txt, cx, cy in [("A1", inset, int(H * 0.18)),
                        ("A2", W - inset, int(H * 0.18)),
                        ("B1", inset, int(H * 0.82)),
                        ("B2", W - inset, int(H * 0.82))]:
        draw.text((cx + scaled(50, W), cy - scaled(14, W)),
                  txt, font=gridlabel_font, fill=(255, 255, 255))

    # ---- north arrow ----
    n_cx = int(W * 0.84); n_cy = int(H * 0.30)
    ah = scaled(80, W); abase = scaled(22, W); aw = max(1, scaled(4, W))
    draw.polygon([(n_cx, n_cy - ah // 2),
                  (n_cx - abase, n_cy + ah // 2),
                  (n_cx + abase, n_cy + ah // 2)],
                 outline=(255, 255, 255), width=aw)
    nf = load_font(scaled(40, W))
    nb = draw.textbbox((0, 0), 'N', font=nf)
    draw.text((n_cx - (nb[2] - nb[0]) // 2, n_cy + ah // 2 + scaled(12, W)),
              'N', font=nf, fill=(255, 255, 255))

    # ---- footer stats grid ----
    foot_rule_y = footer_top + scaled(30, W)
    draw.rectangle([margin, foot_rule_y, W - margin,
                    foot_rule_y + thick_rule_w], fill=(255, 255, 255))
    draw.rectangle([margin, foot_rule_y + scaled(22, W), W - margin,
                    foot_rule_y + scaled(22, W) + hairline_w], fill=(255, 255, 255))

    keys = [("DISTANCE", args.distance), ("TIME", args.time),
            ("PACE", args.pace), ("ELEV GAIN", args.elev)]
    grid_top = foot_rule_y + scaled(65, W)
    col_w = (W - 2 * margin) // 4
    lbl_font = load_font(scaled(34, W), mono=True)
    val_font = load_font(scaled(78, W))
    gap_font = load_font(scaled(40, W), mono=True)
    lbl_tracking = scaled(6, W)
    div_w = max(1, scaled(3, W))

    for i in range(1, 4):
        x = margin + i * col_w
        draw.rectangle([x - div_w, grid_top, x + div_w, H - scaled(80, W)],
                       fill=(255, 255, 255))

    for i, (key, val) in enumerate(keys):
        cell_cx = margin + i * col_w + col_w // 2
        lw = text_width_spaced(key, lbl_font, lbl_tracking)
        draw_text_spaced((cell_cx - lw // 2, grid_top + scaled(10, W)),
                         key, lbl_font, (255, 255, 255), lbl_tracking)
        vb = draw.textbbox((0, 0), val, font=val_font)
        vw = vb[2] - vb[0]
        draw.text((cell_cx - vw // 2, grid_top + scaled(65, W)),
                  val, font=val_font, fill=(255, 255, 255))
        # Grade-adjusted pace tucked under the PACE value (only if provided)
        if key == 'PACE':
            gap_val = (getattr(args, 'gap', '') or '').strip()
            if gap_val and gap_val != '—':
                gtext = 'GAP ' + gap_val
                gbb = draw.textbbox((0, 0), gtext, font=gap_font)
                gw = gbb[2] - gbb[0]
                draw.text((cell_cx - gw // 2, grid_top + scaled(160, W)),
                          gtext, font=gap_font, fill=(190, 190, 190))


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--photo', required=True, help='Path to the runner photo (JPG/PNG)')
    p.add_argument('--route', required=True,
                   help='Path to the transparent Strava route overlay PNG')
    p.add_argument('--output', required=True, help='Output JPG path')
    p.add_argument('--title', default='YOUR RACE', help='Race title (top)')
    p.add_argument('--location', default='LOCATION  ·  COORDINATES',
                   help='Subtitle line under title')
    p.add_argument('--distance', default='—', help='Distance stat')
    p.add_argument('--time',     default='—', help='Time stat')
    p.add_argument('--pace',     default='—', help='Pace stat')
    p.add_argument('--gap',      default='',  help='Grade-adjusted pace, shown under Pace')
    p.add_argument('--elev',     default='—', help='Elevation gain stat')
    p.add_argument('--segment',  default='rembg', choices=['rembg', 'grabcut', 'none'],
                   help='Foreground (runner) segmentation method')
    p.add_argument('--bbox', default=None,
                   help='For --segment grabcut: bounding box "x,y,w,h" around the runner')
    args = p.parse_args()

    poster = build_poster(args)
    os.makedirs(os.path.dirname(os.path.abspath(args.output)) or '.', exist_ok=True)
    poster.save(args.output, quality=92, optimize=True)
    print(f"Saved {args.output}  ({poster.size[0]}x{poster.size[1]})")


if __name__ == '__main__':
    main()
