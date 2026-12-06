#!/usr/bin/env python3
"""Serve a directory and proxy /api/ to a control plane, on one origin.

    same-origin.py ROOT PORT API

For the browser checks (check-live, check-archive-play): a session cookie is
origin-scoped, and the real deployment puts nginx in front of both the page
and the API.
"""
import http.server
import sys
import urllib.error
import urllib.request

ROOT, PORT, API = sys.argv[1], int(sys.argv[2]), sys.argv[3]
HOP = ("transfer-encoding", "connection")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def _proxy(self, body=None):
        request = urllib.request.Request(API + self.path, data=body, method=self.command)
        for header in ("content-type", "cookie"):
            if self.headers.get(header):
                request.add_header(header, self.headers[header])
        try:
            with urllib.request.urlopen(request) as upstream:
                self.send_response(upstream.status)
                for key, value in upstream.getheaders():
                    if key.lower() not in HOP:
                        self.send_header(key, value)
                self.end_headers()
                self.wfile.write(upstream.read())
        except urllib.error.HTTPError as err:
            self.send_response(err.code)
            for key, value in err.headers.items():
                if key.lower() not in HOP:
                    self.send_header(key, value)
            self.end_headers()
            self.wfile.write(err.read() or b"")

    def do_GET(self):
        self._proxy() if self.path.startswith("/api/") else super().do_GET()

    def do_POST(self):
        self._proxy(self.rfile.read(int(self.headers.get("content-length") or 0)))

    def log_message(self, *a):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
