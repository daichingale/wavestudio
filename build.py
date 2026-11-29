from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
html = (ROOT / 'index.html').read_text(encoding='utf-8')
css = (ROOT / 'style.css').read_text(encoding='utf-8')
html = re.sub(r'<link rel="stylesheet" href="style\.css(?:\?[^"]*)?">', lambda _: f'<style>\n{css}\n</style>', html)
for name in ('engine.js', 'recovery.js', 'collaboration.js', 'app.js'):
    js = (ROOT / name).read_text(encoding='utf-8').replace('</script', '<\\/script')
    pattern = rf'<script src="{re.escape(name)}(?:\?[^"]*)?"></script>'
    html = re.sub(pattern, lambda _: f'<script>\n{js}\n</script>', html)
(ROOT / 'WaveStudio.html').write_text(html, encoding='utf-8')
