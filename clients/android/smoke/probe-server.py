#!/usr/bin/env python3
"""Probe-only Jellyfin server for the custom-headers persistence flow
(clients/android/maestro/headers-persistence-flow.yaml).

Serves a valid GET /System/Info/Public response so the app's connect probe
accepts the address (SDK "recommended server" scoring needs a parseable
PublicSystemInfo with a supported version; 10.11.11 = the SDK's own API
version) and 404s everything else. Effect: Connect succeeds (which is what
persists the custom headers to the Room DB - ServerSelection only calls
switchServer/onConnected after the probe passes), then the embedded WebView
gets a main-frame HTTP error loading "/" and bounces back to the connect
screen - where the editor reloads the headers from Room.

Also logs every request line + headers (like header-echo.py), handy for
debugging. Usage: probe-server.py <port> <logfile>
"""
import http.server
import json
import sys

PORT = int(sys.argv[1])
LOG = sys.argv[2]

SYSTEM_INFO = {
    "ServerName": "qa-probe",
    "Id": "3f4a0f2e-6f4d-4a3b-9c2d-1a2b3c4d5e6f",
    "Version": "10.11.11",
    "ProductName": "Jellyfin Server",
    "OperatingSystem": "Linux",
    "StartupWizardCompleted": True,
}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _log(self):
        with open(LOG, 'a') as f:
            f.write(f'--- {self.command} {self.path}\n')
            for name, value in self.headers.items():
                f.write(f'{name}: {value}\n')

    def _reply(self, code, body=b'', content_type='application/json'):
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _handle(self):
        self._log()
        if self.path.rstrip('/') == '/System/Info/Public':
            self._reply(200, json.dumps(SYSTEM_INFO).encode())
        else:
            self._reply(404, b'not found', 'text/plain')

    do_GET = do_POST = do_HEAD = _handle

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
