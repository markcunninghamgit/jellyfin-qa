#!/usr/bin/env python3
"""Header-capture HTTP server: logs every request line + headers to a file,
returns 404 for everything. Used to prove the Android app's custom headers
arrive on probe requests. Usage: header-echo.py <port> <logfile>"""
import http.server
import sys

PORT = int(sys.argv[1])
LOG = sys.argv[2]


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _handle(self):
        with open(LOG, 'a') as f:
            f.write(f'--- {self.command} {self.path}\n')
            for name, value in self.headers.items():
                f.write(f'{name}: {value}\n')
        self.send_response(404)
        self.send_header('Content-Length', '0')
        self.end_headers()

    do_GET = do_POST = do_HEAD = _handle

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
