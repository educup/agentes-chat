"""Generate the fork's app and email art from the EducUp Vilin vector.

Run from the repository with: uv run --with cairosvg --with pillow python branding/generate.py
"""
import base64
import gzip
import io
import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path

import cairosvg
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "apps/web/public"
MOBILE = ROOT / "apps/mobile/assets"
BRAND = json.loads((ROOT / "packages/i18n/src/brand.json").read_text())
ICON_RADIUS = BRAND["iconRadiusPercent"]
SOURCE = (ROOT / "branding/vilin.svg").read_text().strip()
view_box = ET.fromstring(SOURCE).attrib["viewBox"]
_, _, view_width, view_height = map(float, view_box.split())
ART = SOURCE.split(">", 1)[1].removesuffix("</svg>")


def svg(background=None, width=80, radius=ICON_RADIUS):
    plate = f'<rect width="100" height="100" rx="{radius}" fill="{background}"/>' if background else ""
    left = (100 - width) / 2
    top = (100 - width * view_height / view_width) / 2
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="Vilin">'
        f'{plate}<g transform="translate({left:.4f} {top:.4f}) scale({width / view_width:.8f})">{ART}</g></svg>'
    )


def raster(size, background=None, width=80, radius=0):
    data = cairosvg.svg2png(bytestring=svg(background, width, radius).encode(), output_width=size, output_height=size)
    return Image.open(io.BytesIO(data)).convert("RGBA")


def save(image, path, opaque=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    (image.convert("RGB") if opaque else image).save(path, optimize=True)


def monochrome(size, width, ink="white"):
    # A silhouette with eyes and nose cut out. The launcher or menu bar supplies the tint.
    mask = raster(size, width=width).getchannel("A")
    cutouts = Image.new("L", (size * 4, size * 4))
    draw = ImageDraw.Draw(cutouts)
    for x, y, w, h in [(36, 51, 4, 6), (60, 51, 4, 6), (47, 58, 6, 4)]:
        boxes = [((v - 50) * width / 80 + 50) * size / 25 for v in (x, y, x + w, y + h)]
        draw.ellipse(boxes, fill=255)
    cutouts = cutouts.resize((size, size), Image.Resampling.LANCZOS)
    mask.paste(0, mask=cutouts)
    image = Image.new("RGBA", (size, size), ink)
    image.putalpha(mask)
    return image


color = BRAND["color"]
mark = svg(color)
for folder in (PUBLIC, ROOT / "apps/desktop/public"):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "favicon.svg").write_text(mark + "\n")
    (folder / "vilin-face.svg").write_text(svg() + "\n")
(ROOT / "branding/name.txt").write_text(BRAND["name"])
for file, keys in [
    (PUBLIC / "manifest.webmanifest", {"name": "name", "short_name": "shortName"}),
    (ROOT / "apps/desktop/src-tauri/tauri.conf.json", {"productName": "name", "title": "name", "shortDescription": "name"}),
]:
    contents = file.read_text()
    for field, key in keys.items():
        contents = re.sub(rf'("{field}": )"[^"]+"', lambda m: m[1] + json.dumps(BRAND[key]), contents, count=1)
    file.write_text(contents)
worker = PUBLIC / "sw.js"
worker.write_text(re.sub(r'(data.title : )"[^"]+"', lambda m: m[1] + json.dumps(BRAND["name"]), worker.read_text()))
(ROOT / "packages/i18n/src/vilin.ts").write_text(
    "// Generated from branding/vilin.svg by branding/generate.py.\n"
    + "export const vilinSvg =\n  " + repr(mark) + ";\n"
)
web = raster(512, color)
save(web, PUBLIC / "icon-512.png", opaque=True)
save(web.resize((192, 192), Image.Resampling.LANCZOS), PUBLIC / "icon-192.png", opaque=True)
save(raster(512, color, 66), PUBLIC / "icon-maskable-512.png", opaque=True)
save(raster(180, color), PUBLIC / "apple-touch-icon.png", opaque=True)
raster(48, color, radius=ICON_RADIUS).save(PUBLIC / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
save(monochrome(96, 82), PUBLIC / "push-badge.png")
save(monochrome(96, 78), MOBILE / "images/notification-icon.png")
save(raster(384, color, radius=ICON_RADIUS), MOBILE / "images/splash-icon.png")

colors = {
    "night": ("#0879bf", "#075085"),
    "moon": ("#6358bb", "#373262"),
    "sky": (color, "#0876b9"),
    "peekNight": (color, "#075085"),
    "peekSky": ("#0a94ce", "#075974"),
}
for name, (light, dark) in colors.items():
    folder = MOBILE / "app-icons" / name
    ios = raster(1024, light)
    ios_dark = raster(1024, dark)
    save(ios, folder / "ios.png", opaque=True)
    save(ios_dark, folder / "ios-dark.png", opaque=True)
    save(ImageOps.grayscale(ios_dark).convert("RGB"), folder / "ios-tinted.png", opaque=True)
    size = 1024 if name == "peekNight" else 432
    save(raster(size, width=60), folder / "android-foreground.png")
    save(Image.new("RGB", (size, size), light), folder / "android-background.png")
    save(monochrome(size, 60), folder / "android-monochrome.png")
    if name != "peekNight":
        save(raster(192, light, radius=ICON_RADIUS), folder / "android-legacy.png")
    save(raster(180, light), folder / "preview.png", opaque=True)
    save(raster(180, dark), folder / "preview-dark.png", opaque=True)
    save(raster(160, light), PUBLIC / f"app-icons/{name}.png", opaque=True)
    raster(48, light, radius=ICON_RADIUS).save(PUBLIC / f"app-icons/{name}.ico", sizes=[(16, 16), (32, 32), (48, 48)])
    save(raster(256, light, radius=ICON_RADIUS), ROOT / f"branding/desktop/app/{name}-tile.png")
    save(raster(512, light, radius=ICON_RADIUS), ROOT / f"branding/desktop/app/{name}.png")

# Desktop build inputs. Tauri generates the platform containers and sizes from these.
master = raster(1024, color, radius=ICON_RADIUS)
mac = Image.new("RGBA", master.size)
mac.alpha_composite(master.resize((824, 824), Image.Resampling.LANCZOS), (100, 100))
save(mac, ROOT / "branding/desktop/master.png")
save(master, ROOT / "branding/desktop/master-tile.png")
base = monochrome(36, 80, "black")
for state in ("idle", "working", "paused", "offline", "update", "browsing", "needs", "attention"):
    icon = base.copy()
    draw = ImageDraw.Draw(icon)
    if state == "offline":
        alpha = icon.getchannel("A")
        icon.putalpha(ImageChops.subtract(alpha, alpha.filter(ImageFilter.MinFilter(3))))
    elif state in ("update", "browsing", "needs", "attention", "working", "paused"):
        draw.ellipse((21, 21, 35, 35), fill=(0, 0, 0, 0))
        if state == "paused":
            draw.rectangle((26, 24, 27, 31), fill="black")
            draw.rectangle((30, 24, 31, 31), fill="black")
        elif state == "browsing":
            draw.ellipse((24, 24, 33, 33), outline="black", width=2)
        elif state == "update":
            draw.line((29, 23, 29, 32), fill="black", width=2)
            draw.line((25, 28, 29, 32, 33, 28), fill="black", width=2)
        else:
            draw.ellipse((24, 24, 33, 33), fill="black")
            if state == "attention":
                draw.line((29, 26, 29, 29), fill=(0, 0, 0, 0), width=1)
                draw.point((29, 31), fill=(0, 0, 0, 0))
    save(icon, ROOT / f"branding/desktop/tray/{state}.png")

# The app's wordmarks have transparent or stable backgrounds so email clients can choose the right variant.
font = ROOT / "apps/mobile/assets/fonts/FunnelDisplay-Light.ttf"
for file, art in [
    ("vilin", raster(128, color, radius=ICON_RADIUS)),
    ("wordmark", Image.new("RGBA", (544, 128))),
]:
    if file == "wordmark":
        ImageDraw.Draw(art).text((272, 64), BRAND["name"], anchor="mm", fill="#ffffff", font=ImageFont.truetype(font, 76))
    (ROOT / f"branding/desktop/{file}.rgba.gz").write_bytes(gzip.compress(art.tobytes(), mtime=0))
for filename, ink, paper in [
    ("logo-ink.png", "#111a28", None),
    ("logo-bone.png", "#ffffff", None),
    ("logo-ink-tile.png", "#111a28", "white"),
]:
    wordmark = Image.new("RGBA", (346, 72), paper or (0, 0, 0, 0))
    wordmark.alpha_composite(raster(64, color, radius=ICON_RADIUS), (4, 4))
    ImageDraw.Draw(wordmark).text((82, 36), BRAND["name"], anchor="lm", fill=ink, font=ImageFont.truetype(font, 34))
    save(wordmark, PUBLIC / "email" / filename)
save(raster(96, color, radius=ICON_RADIUS), PUBLIC / "email/mark.png")

share = Image.new("RGB", (1200, 630), "#eaf7ff")
share.paste(raster(310, color, radius=ICON_RADIUS), (100, 160), raster(310, color, radius=ICON_RADIUS).getchannel("A"))
pen = ImageDraw.Draw(share)
pen.text((480, 230), BRAND["name"], fill="#102444", font=ImageFont.truetype(font, 74))
pen.multiline_text((485, 335), "Your team and your agents,\nin the same conversation.", fill="#294566",
                   font=ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 34), spacing=12)
save(share, PUBLIC / "og.png", opaque=True)

# This self-contained fallback is served when the app and its public files are down.
fallback = PUBLIC / "unavailable.html"
page = fallback.read_text()
mark_png = io.BytesIO()
raster(32, color, radius=ICON_RADIUS).quantize(colors=24).save(mark_png, format="PNG", optimize=True)
url = "data:image/png;base64," + base64.b64encode(mark_png.getvalue()).decode()
page = re.sub(r'(<link rel="icon" type="image/)(?:svg\+xml|png)(" href=")[^"]+(">)',
              lambda m: m[1] + "png" + m[2] + url + m[3], page)
inline_mark = f'<img class="mark" alt="" src="{url}">'
page = re.sub(r'<svg class="mark"[^\n]+</svg>|<img class="mark"[^>]+>', lambda _: inline_mark, page)
fallback.write_text(page)
