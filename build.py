from pathlib import Path

ROOT = Path(__file__).resolve().parent
html = (ROOT / 'index.html').read_text(encoding='utf-8')
css = (ROOT / 'style.css').read_text(encoding='utf-8')
html = html.replace('<link rel="stylesheet" href="style.css">', f'<style>\n{css}\n</style>')
for name in ('engine.js', 'recovery.js', 'collaboration.js', 'app.js'):
    js = (ROOT / name).read_text(encoding='utf-8').replace('</script', '<\\/script')
    html = html.replace(f'<script src="{name}"></script>', f'<script>\n{js}\n</script>')
(ROOT / 'WaveStudio.html').write_text(html, encoding='utf-8')
