#!/usr/bin/env python3
# Copyright 2026 Christian Loitsch
# SPDX-License-Identifier: Apache-2.0
"""label-gateway: serves the label PWA and forwards print jobs to CUPS.

Standard library only. It keeps no state. Configure it with environment variables:

  LABEL_PRINTER      CUPS queue name                     (default: PT_2430PC)
  LABEL_LISTEN       host:port to bind                   (default: 127.0.0.1:8080)
  LABEL_CUPS_SERVER  optional CUPS server for lp -h      (default: local CUPS)

API
  GET  /api/config   printer info and supported tapes
  POST /api/jobs     body: packed 1-bit bitmap (1 = black, rows MSB-first,
                     each row padded to a full byte), Content-Type
                     application/x-label-bitmap, query: tape, width, copies
                     -> 202 {"job": "<cups job id>"}
  GET  /healthz      liveness
"""

import http.server
import json
import logging
import os
import re
import socket
import subprocess
import sys
import urllib.parse
import zlib

DPI = 180
# Tape width (mm) -> page width in points, as given by the ptouch driver PPD (tz-N).
TAPE_POINTS = {6: 17, 9: 26, 12: 34, 18: 51, 24: 68}
MIN_LENGTH_PT = 36  # ParamCustomPageSize minimum in the PPD (~12.7 mm)
MAX_LENGTH_PT = 1440  # 20 in / ~508 mm; a sane upper bound for one label
MAX_COPIES = 50
BITMAP_TYPE = "application/x-label-bitmap"
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")

log = logging.getLogger("label-gateway")


def tape_dots(points):
    """Pixel height of a tape (at DPI) for a page width given in points."""
    return points * DPI // 72


# A label's length in dots must be a multiple of this, so that its length in points is a
# whole number (180 dpi: 5 dots = 2 pt). That keeps the lp PageSize option exact.
LENGTH_STEP_DOTS = DPI // 36


class Config:
    def __init__(self, printer="PT_2430PC", listen="127.0.0.1:8080", cups_server=None):
        self.printer = printer
        host, _, port = listen.rpartition(":")
        self.host = host.strip("[]") or "127.0.0.1"
        self.port = int(port)
        self.cups_server = cups_server or None

    @classmethod
    def from_env(cls, env=os.environ):
        return cls(
            printer=env.get("LABEL_PRINTER", "PT_2430PC"),
            listen=env.get("LABEL_LISTEN", "127.0.0.1:8080"),
            cups_server=env.get("LABEL_CUPS_SERVER"),
        )

    def cups_args(self):
        return ["-h", self.cups_server] if self.cups_server else []


# --------------------------------------------------------------------------- printing


def build_pdf(bits, width, height, tape_pt, length_pt):
    """Single-page PDF for a portrait tape page (tape_pt x length_pt).

    The bitmap is the label as the user sees it (width = length along the tape,
    height = across the tape). It is rotated by 90 degrees so that it fills the portrait
    page exactly. That way CUPS doesn't need to auto-rotate or scale anything.
    """
    image = zlib.compress(bits, 9)
    content = f"q 0 {length_pt} {-tape_pt} 0 {tape_pt} 0 cm /Im0 Do Q".encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {tape_pt} {length_pt}] "
            "/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>"
        ).encode(),
        (
            f"<< /Type /XObject /Subtype /Image /Width {width} /Height {height} "
            "/ColorSpace /DeviceGray /BitsPerComponent 1 /Decode [1 0] "
            f"/Interpolate false /Filter /FlateDecode /Length {len(image)} >>\n"
        ).encode()
        + b"stream\n" + image + b"\nendstream",
        f"<< /Length {len(content)} >>\n".encode() + b"stream\n" + content + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    ).encode()
    return bytes(out)


class BadRequest(Exception):
    pass


def parse_job(query, body):
    """Validate a print request. Returns (tape_mm, width, height, copies)."""

    def integer(name, default=None):
        values = query.get(name)
        if not values:
            if default is None:
                raise BadRequest(f"missing parameter: {name}")
            return default
        if not re.fullmatch(r"\d{1,6}", values[0]):
            raise BadRequest(f"invalid parameter: {name}")
        return int(values[0])

    tape = integer("tape")
    if tape not in TAPE_POINTS:
        raise BadRequest(f"unsupported tape width: {tape} mm")
    width = integer("width")
    copies = integer("copies", 1)
    height = tape_dots(TAPE_POINTS[tape])
    if width % LENGTH_STEP_DOTS:
        raise BadRequest(f"width must be a multiple of {LENGTH_STEP_DOTS} dots")
    length_pt = width * 72 // DPI
    if not MIN_LENGTH_PT <= length_pt <= MAX_LENGTH_PT:
        raise BadRequest(f"label length must be {MIN_LENGTH_PT}-{MAX_LENGTH_PT} pt")
    if not 1 <= copies <= MAX_COPIES:
        raise BadRequest(f"copies must be 1-{MAX_COPIES}")
    expected = (width + 7) // 8 * height
    if len(body) != expected:
        raise BadRequest(f"bitmap must be {expected} bytes for {width}x{height}")
    return tape, width, height, copies


def submit_job(cfg, pdf, tape, length_pt, copies):
    cmd = ["lp", *cfg.cups_args(), "-d", cfg.printer, "-t", "label", "-n", str(copies),
           "-o", f"PageSize=Custom.{TAPE_POINTS[tape]}x{length_pt}", "-"]
    log.info("printing: %s", " ".join(cmd))
    result = subprocess.run(cmd, input=pdf, capture_output=True, timeout=30)
    stdout = result.stdout.decode(errors="replace")
    stderr = result.stderr.decode(errors="replace").strip()
    if result.returncode != 0:
        raise RuntimeError(stderr or f"lp exited with {result.returncode}")
    match = re.search(r"request id is (\S+)", stdout)
    return match.group(1) if match else None


def printer_tapes(cfg):
    """Tape widths and the default that the queue's PPD offers (tz-N page sizes)."""
    tapes, default = sorted(TAPE_POINTS), 12
    try:
        result = subprocess.run(["lpoptions", *cfg.cups_args(), "-p", cfg.printer, "-l"],
                                capture_output=True, timeout=10, text=True)
        for line in result.stdout.splitlines():
            if line.startswith("PageSize/"):
                found = [(m.group(1) == "*", int(m.group(2)))
                         for m in re.finditer(r"(\*?)tz-(\d+)\b", line)]
                known = [(star, mm) for star, mm in found if mm in TAPE_POINTS]
                if known:
                    tapes = [mm for _, mm in known]
                    default = next((mm for star, mm in known if star), tapes[0])
    except (OSError, subprocess.SubprocessError) as error:
        log.warning("lpoptions failed: %s", error)
    if default not in tapes:
        default = tapes[0]
    return tapes, default


def printer_state(cfg):
    try:
        result = subprocess.run(["lpstat", *cfg.cups_args(), "-p", cfg.printer],
                                capture_output=True, timeout=10, text=True)
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    out = result.stdout
    for state in ("idle", "printing", "disabled"):
        if f" {state}" in out or f"is {state}" in out:
            return state
    return "unknown"


# --------------------------------------------------------------------------- http

CSP = ("default-src 'self'; img-src 'self' data: blob:; style-src 'self'; "
       "script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; "
       "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
}


def load_static(directory):
    """Map URL path -> (content type, bytes). Loaded once at startup, so requests can
    never reach anything outside this set."""
    files = {}
    for root, _, names in os.walk(directory):
        for name in names:
            path = os.path.join(root, name)
            ext = os.path.splitext(name)[1].lower()
            if ext not in CONTENT_TYPES:
                continue
            url = "/" + os.path.relpath(path, directory).replace(os.sep, "/")
            with open(path, "rb") as handle:
                files[url] = (CONTENT_TYPES[ext], handle.read())
    if "/index.html" in files:
        files["/"] = files["/index.html"]
    return files


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "label-gateway"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 30  # seconds per socket operation; stops slow clients from tying up threads
    max_body = 256 * 1024

    cfg: Config
    static: dict

    def log_message(self, fmt, *args):
        log.info("%s %s", self.address_string(), fmt % args)

    def send(self, status, body=b"", content_type="application/json", extra=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        for key, value in extra:
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status, payload):
        self.send(status, json.dumps(payload).encode(), extra=[("Cache-Control", "no-store")])

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/healthz":
            return self.send(200, b"ok\n", "text/plain")
        if path == "/api/config":
            tapes, default = printer_tapes(self.cfg)
            return self.send_json(200, {
                "printer": self.cfg.printer,
                "state": printer_state(self.cfg),
                "dpi": DPI,
                "tapes": [{"mm": mm, "points": TAPE_POINTS[mm],
                           "dots": tape_dots(TAPE_POINTS[mm])} for mm in tapes],
                "defaultTape": default,
                "lengthStepDots": LENGTH_STEP_DOTS,
                "minLengthDots": MIN_LENGTH_PT * DPI // 72,
                "maxLengthDots": MAX_LENGTH_PT * DPI // 72,
                "maxCopies": MAX_COPIES,
            })
        entry = self.static.get(path)
        if entry is None:
            return self.send_json(404, {"error": "not found"})
        content_type, body = entry
        # Always revalidate; the service worker handles offline caching.
        self.send(200, body, content_type, extra=[("Cache-Control", "no-cache")])

    def do_POST(self):
        split = urllib.parse.urlsplit(self.path)
        if split.path != "/api/jobs":
            return self.send_json(404, {"error": "not found"})
        # A non-form content type forces a CORS preflight for cross-site requests. This
        # server never answers a preflight, so other sites can't trigger prints (CSRF).
        content_type = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
        if content_type != BITMAP_TYPE:
            return self.send_json(415, {"error": f"Content-Type must be {BITMAP_TYPE}"})
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.send_json(411, {"error": "Content-Length required"})
        if not 0 <= length <= self.max_body:
            self.close_connection = True
            return self.send_json(413, {"error": "bitmap too large"})
        body = self.rfile.read(length)
        try:
            tape, width, height, copies = parse_job(urllib.parse.parse_qs(split.query), body)
        except BadRequest as error:
            return self.send_json(400, {"error": str(error)})
        length_pt = width * 72 // DPI
        pdf = build_pdf(body, width, height, TAPE_POINTS[tape], length_pt)
        try:
            job = submit_job(self.cfg, pdf, tape, length_pt, copies)
        except (OSError, subprocess.SubprocessError, RuntimeError) as error:
            log.error("lp failed: %s", error)
            return self.send_json(502, {"error": f"printing failed: {error}"})
        self.send_json(202, {"job": job})


def make_server(cfg, static_dir=STATIC_DIR):
    handler = type("BoundHandler", (Handler,), {"cfg": cfg, "static": load_static(static_dir)})
    server_class = http.server.ThreadingHTTPServer
    if ":" in cfg.host:  # IPv6 literal such as [::]
        server_class = type("ThreadingHTTPServer6", (server_class,),
                            {"address_family": socket.AF_INET6})
    server = server_class((cfg.host, cfg.port), handler)
    server.daemon_threads = True
    return server


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s",
                        stream=sys.stderr)
    cfg = Config.from_env()
    server = make_server(cfg)
    log.info("listening on %s:%d, printer %s", cfg.host, server.server_port, cfg.printer)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
