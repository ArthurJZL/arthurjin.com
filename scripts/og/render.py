"""Render scripts/og/og.html to public/og.png (1200x630). Run: python3 -I scripts/og/render.py"""
import asyncio
import io
from pathlib import Path

from playwright.async_api import async_playwright
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "scripts" / "og" / "og.html"
OUT = ROOT / "public" / "og.png"


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
        page = await browser.new_page(viewport={"width": 1200, "height": 630}, device_scale_factor=1)
        await page.goto(SRC.as_uri())
        await page.evaluate("document.fonts.ready")
        await page.wait_for_timeout(300)
        png = await page.screenshot(type="png")
        await browser.close()
    img = Image.open(io.BytesIO(png)).convert("RGB")
    assert img.size == (1200, 630), img.size
    # A 64-colour adaptive palette keeps the flat dark card crisp and small.
    img.quantize(colors=64, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).save(OUT, optimize=True)
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB)")


asyncio.run(main())
