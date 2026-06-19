#!/usr/bin/env python3
"""
server.py — Minimal HTTP server for trail_poster.

Stdlib only. No Flask, no framework. Serves index.html and processes
multipart form uploads on POST /generate.

Run directly:
    python3 server.py --host 127.0.0.1 --port 8765

Then reverse-proxy through Nginx or Apache (see README).
"""
import argparse
import io
import os
import shutil
import sys
import tempfile
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

THIS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, THIS_DIR)
from trail_poster import build_poster   # noqa: E402

MAX_UPLOAD_BYTES = 50 * 1024 * 1024   # 50 MB hard cap on a single request


# ---------- multipart/form-data parser (stdlib only) ----------
def parse_multipart(body: bytes, boundary: str):
    """Return a dict of name -> (filename_or_None, bytes_or_str).

    Files come through as (filename, bytes); plain fields as (None, str).
    """
    sep = b'--' + boundary.encode()
    end = sep + b'--'
    # Strip the trailing terminator
    idx = body.rfind(end)
    if idx != -1:
        body = body[:idx]
    parts = body.split(sep)
    out = {}
    for part in parts:
        # First part is empty (before first boundary); skip it
        if not part or part in (b'\r\n', b'\n'):
            continue
        # Each part starts with \r\n after the boundary
        if part.startswith(b'\r\n'):
            part = part[2:]
        if part.endswith(b'\r\n'):
            part = part[:-2]
        if b'\r\n\r\n' not in part:
            continue
        headers_raw, content = part.split(b'\r\n\r\n', 1)
        headers = {}
        for line in headers_raw.decode('utf-8', errors='replace').split('\r\n'):
            if ':' in line:
                k, v = line.split(':', 1)
                headers[k.strip().lower()] = v.strip()
        disposition = headers.get('content-disposition', '')
        name = None
        filename = None
        for token in disposition.split(';'):
            token = token.strip()
            if token.startswith('name='):
                name = token.split('=', 1)[1].strip('"')
            elif token.startswith('filename='):
                filename = token.split('=', 1)[1].strip('"')
        if not name:
            continue
        if filename is not None:
            out[name] = (filename, content)
        else:
            out[name] = (None, content.decode('utf-8', errors='replace'))
    return out


# ---------- request handler ----------
class Handler(BaseHTTPRequestHandler):
    server_version = "TrailPoster/1.0"

    def _send(self, status, body, content_type='text/plain; charset=utf-8', extra_headers=None):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        # Serve the form at root (or any unknown GET path under reverse-proxy)
        if self.path in ('/', '/index.html'):
            try:
                with open(os.path.join(THIS_DIR, 'index.html'), 'rb') as f:
                    html = f.read()
                self._send(200, html, 'text/html; charset=utf-8')
            except FileNotFoundError:
                self._send(500, "index.html not found next to server.py")
            return
        self._send(404, "Not found")

    def do_POST(self):
        if not self.path.endswith('/generate'):
            self._send(404, "Not found")
            return

        ctype = self.headers.get('Content-Type', '')
        if 'multipart/form-data' not in ctype:
            self._send(400, "Expected multipart/form-data")
            return

        # Extract boundary
        boundary = None
        for tok in ctype.split(';'):
            tok = tok.strip()
            if tok.lower().startswith('boundary='):
                boundary = tok.split('=', 1)[1].strip('"')
                break
        if not boundary:
            self._send(400, "Missing multipart boundary")
            return

        clen = self.headers.get('Content-Length')
        if clen is None:
            self._send(411, "Content-Length required")
            return
        try:
            length = int(clen)
        except ValueError:
            self._send(400, "Invalid Content-Length")
            return
        if length <= 0:
            self._send(400, "Empty request body")
            return
        if length > MAX_UPLOAD_BYTES:
            self._send(413, f"Request too large (max {MAX_UPLOAD_BYTES} bytes)")
            return

        body = self.rfile.read(length)
        if len(body) != length:
            self._send(400, "Upload truncated (body shorter than Content-Length)")
            return

        try:
            fields = parse_multipart(body, boundary)
        except Exception as e:
            self._send(400, f"Failed to parse upload: {e}")
            return

        if 'photo' not in fields or fields['photo'][0] is None:
            self._send(400, "Missing 'photo' upload")
            return
        if 'route' not in fields or fields['route'][0] is None:
            self._send(400, "Missing 'route' upload")
            return

        # Save uploads & generate poster in a temp dir
        work = tempfile.mkdtemp(prefix='trail_poster_')
        try:
            # Sanitize client-supplied filenames to a bare basename — never trust
            # them in a path join (an absolute path or "../" would escape `work`).
            def safe_name(raw, fallback):
                base = os.path.basename(raw or '')
                return base if base and not base.startswith('.') else fallback
            photo_path  = os.path.join(work, safe_name(fields['photo'][0], 'photo_input'))
            route_path  = os.path.join(work, safe_name(fields['route'][0], 'route_input'))
            output_path = os.path.join(work, 'poster.jpg')
            with open(photo_path, 'wb') as f: f.write(fields['photo'][1])
            with open(route_path, 'wb') as f: f.write(fields['route'][1])

            def field(name, default=''):
                v = fields.get(name)
                return v[1] if v is not None else default

            class A: pass
            a = A()
            a.photo    = photo_path
            a.route    = route_path
            a.output   = output_path
            a.title    = field('title', 'YOUR RACE') or 'YOUR RACE'
            a.location = field('location', 'LOCATION  ·  COORDINATES')
            a.distance = field('distance', '—') or '—'
            a.time     = field('time', '—')     or '—'
            a.pace     = field('pace', '—')     or '—'
            a.gap      = field('gap', '')        or ''
            a.elev     = field('elev', '—')     or '—'
            a.segment  = field('segment', 'rembg') or 'rembg'
            a.bbox     = field('bbox', '') or None

            poster = build_poster(a)
            poster.save(output_path, quality=92, optimize=True)

            with open(output_path, 'rb') as f:
                data = f.read()
            self._send(200, data, 'image/jpeg',
                       extra_headers={'Content-Disposition':
                                      'inline; filename="trail_poster.jpg"'})
        except SystemExit as e:
            self._send(400, f"Bad input: {e}")
        except Exception as e:
            traceback.print_exc()
            self._send(500, f"Generation failed: {type(e).__name__}: {e}")
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def log_message(self, fmt, *args):
        # Slightly tidier than the default stderr noise
        sys.stderr.write(f"[{self.log_date_time_string()}] {self.address_string()} - {fmt % args}\n")


# ---------- entry point ----------
def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--host', default='127.0.0.1',
                   help='Bind address. Use 0.0.0.0 to listen on all interfaces.')
    p.add_argument('--port', type=int, default=8765, help='Bind port.')
    args = p.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"trail_poster server listening on http://{args.host}:{args.port}", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("Shutting down.", file=sys.stderr)


if __name__ == '__main__':
    main()
