"""Optional local FFmpeg bridge for formats beyond the standalone editor."""
import http.server
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import webbrowser

ROOT = Path(__file__).resolve().parent
LIMIT = 2 * 1024**3
TOKEN = secrets.token_urlsafe(32)
FFMPEG = shutil.which('ffmpeg')
FORMATS = {
    'decode': ('.wav', 'audio/wav', ['-ar', '48000', '-ac', '2', '-c:a', 'pcm_f32le', '-t', '3601']),
    'flac': ('.flac', 'audio/flac', ['-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24']),
    'mp3': ('.mp3', 'audio/mpeg', ['-c:a', 'libmp3lame', '-q:a', '2']),
}


class Handler(http.server.BaseHTTPRequestHandler):
    def local_host(self):
        return f'127.0.0.1:{self.server.server_port}'

    def reply(self, content, media_type):
        self.send_response(200)
        self.send_header('Content-Type', media_type)
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self):
        if self.headers.get('Host') != self.local_host():
            self.send_error(403)
            return
        if self.path == '/':
            html = (ROOT / 'WaveStudio.html').read_bytes()
            if FFMPEG:
                html = html.replace(b'</head>', b'<script src="/bridge.js"></script></head>', 1)
            self.reply(html, 'text/html; charset=utf-8')
        elif self.path == '/bridge.js' and FFMPEG:
            js = '''globalThis.WaveBridge = { async convert(blob, format) {
                const response = await fetch('/convert/' + format, {
                    method: 'POST', headers: { 'X-WaveStudio': TOKEN_VALUE }, body: blob,
                });
                if (!response.ok) throw Error('FFmpegの変換に失敗しました (' + response.status + ')。');
                return response.blob();
            }};'''.replace('TOKEN_VALUE', json.dumps(TOKEN))
            self.reply(js.encode(), 'text/javascript; charset=utf-8')
        else:
            self.send_error(404)

    def do_POST(self):
        host = self.local_host()
        if (self.headers.get('Host') != host or self.headers.get('Origin') != f'http://{host}'
                or not secrets.compare_digest(self.headers.get('X-WaveStudio', ''), TOKEN)):
            self.send_error(403)
            return
        format_name = self.path.removeprefix('/convert/')
        if not FFMPEG or self.path != f'/convert/{format_name}' or format_name not in FORMATS:
            self.send_error(404)
            return
        raw_length = self.headers.get('Content-Length', '')
        if not raw_length.isdecimal() or not 0 < int(raw_length) <= LIMIT:
            self.send_error(413)
            return
        suffix, media_type, options = FORMATS[format_name]
        with tempfile.TemporaryDirectory(prefix='wavestudio-') as folder:
            source = Path(folder) / ('input.bin' if format_name == 'decode' else 'input.wav')
            output = Path(folder) / ('output' + suffix)
            self.connection.settimeout(45)
            try:
                with source.open('wb') as incoming:
                    remaining = int(raw_length)
                    while remaining:
                        chunk = self.rfile.read(min(1024**2, remaining))
                        if not chunk:
                            self.send_error(400)
                            return
                        incoming.write(chunk)
                        remaining -= len(chunk)
                # FFmpeg gets only this job's files, and only pipe-based input for arbitrary media.
                # Formats that require seeking can use the uploaded file via a seekable fd protocol.
                command = [FFMPEG, '-nostdin', '-hide_banner', '-loglevel', 'error',
                           '-protocol_whitelist', 'fd', '-i', 'fd:', '-map', '0:a:0',
                           '-vn', '-sn', '-dn', '-map_metadata', '-1', *options, str(output)]
                with source.open('rb') as input_stream:
                    result = subprocess.run(command, stdin=input_stream, stdout=subprocess.DEVNULL,
                                            stderr=subprocess.DEVNULL, timeout=600, check=False,
                                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                if result.returncode or not output.is_file():
                    self.send_error(422)
                    return
                self.send_response(200)
                self.send_header('Content-Type', media_type)
                self.send_header('Content-Length', str(output.stat().st_size))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                with output.open('rb') as audio:
                    shutil.copyfileobj(audio, self.wfile, 1024**2)
            except (ConnectionError, TimeoutError):
                self.close_connection = True
            except subprocess.TimeoutExpired:
                self.send_error(504)
            except OSError:
                self.send_error(500)


def main():
    if not (ROOT / 'WaveStudio.html').is_file():
        raise SystemExit('WaveStudio.html is missing. Keep the extracted files together.')
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        url = f'http://127.0.0.1:{server.server_port}/'
        print(f'WaveStudio: {url}\nFFmpeg: {FFMPEG or "unavailable"}\nPress Ctrl+C to stop.', flush=True)
        if not os.environ.get('WAVESTUDIO_NO_BROWSER'):
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
