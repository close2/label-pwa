# Copyright 2026 Christian Loitsch
# SPDX-License-Identifier: Apache-2.0
"""Tests for server.py. Fake lp/lpoptions/lpstat executables on PATH record their calls,
so no printer or CUPS is needed. Run with: python3 -m unittest discover -s tests"""

import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import zlib

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import server  # noqa: E402

FAKE_LP = """#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_DIR/lp.args"
cat > "$FAKE_DIR/lp.stdin"
if [ -e "$FAKE_DIR/lp.fail" ]; then echo "lp: printer offline" >&2; exit 1; fi
echo "request id is PT_2430PC-42 (1 file(s))"
"""

FAKE_LPOPTIONS = """#!/bin/sh
echo "PageSize/Page Size: Custom.WIDTHxHEIGHT tz-6 tz-9 *tz-12 tz-18 tz-24"
echo "AutoCut/Auto Cut: *True False"
"""

FAKE_LPSTAT = """#!/bin/sh
echo "printer PT_2430PC is idle.  enabled since Tue 15 Dec 2026 09:56:16 PM UTC"
"""


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake_dir = tempfile.mkdtemp()
        for name, script in (("lp", FAKE_LP), ("lpoptions", FAKE_LPOPTIONS),
                             ("lpstat", FAKE_LPSTAT)):
            path = os.path.join(cls.fake_dir, name)
            with open(path, "w") as handle:
                handle.write(script)
            os.chmod(path, 0o755)
        cls.old_path = os.environ["PATH"]
        os.environ["PATH"] = cls.fake_dir + os.pathsep + cls.old_path
        os.environ["FAKE_DIR"] = cls.fake_dir
        cls.httpd = server.make_server(server.Config(listen="127.0.0.1:0"))
        cls.port = cls.httpd.server_port
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        os.environ["PATH"] = cls.old_path
        shutil.rmtree(cls.fake_dir)

    def setUp(self):
        for name in ("lp.args", "lp.stdin", "lp.fail"):
            path = os.path.join(self.fake_dir, name)
            if os.path.exists(path):
                os.remove(path)

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        data = response.read()
        conn.close()
        return response, data

    def post_job(self, width=300, tape=12, copies=1, body=None, content_type=None):
        height = server.tape_dots(server.TAPE_POINTS.get(tape, 34))
        if body is None:
            body = bytes([0xAA]) * ((width + 7) // 8 * height)
        return self.request(
            "POST", f"/api/jobs?tape={tape}&width={width}&copies={copies}", body,
            {"Content-Type": content_type or server.BITMAP_TYPE})

    def lp_args(self):
        with open(os.path.join(self.fake_dir, "lp.args")) as handle:
            return handle.read().split("\n")[:-1]

    # ---------------------------------------------------------------- static / config

    def test_index_served_with_security_headers(self):
        response, data = self.request("GET", "/")
        self.assertEqual(response.status, 200)
        self.assertIn(b"<html", data)
        self.assertIn("frame-ancestors 'none'", response.getheader("Content-Security-Policy"))
        self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")

    def test_path_traversal_is_not_served(self):
        for path in ("/../server.py", "/%2e%2e/server.py", "/server.py", "/static/../LICENSE"):
            response, _ = self.request("GET", path)
            self.assertEqual(response.status, 404, path)

    def test_config_reads_tapes_from_lpoptions(self):
        response, data = self.request("GET", "/api/config")
        self.assertEqual(response.status, 200)
        config = json.loads(data)
        self.assertEqual([t["mm"] for t in config["tapes"]], [6, 9, 12, 18, 24])
        self.assertEqual(config["defaultTape"], 12)
        self.assertEqual(config["state"], "idle")
        twelve = next(t for t in config["tapes"] if t["mm"] == 12)
        self.assertEqual(twelve, {"mm": 12, "points": 34, "dots": 85})
        self.assertEqual(config["lengthStepDots"], 5)
        self.assertEqual(config["minLengthDots"], 90)

    def test_healthz(self):
        response, data = self.request("GET", "/healthz")
        self.assertEqual((response.status, data), (200, b"ok\n"))

    # ---------------------------------------------------------------- printing

    def test_print_job(self):
        response, data = self.post_job(width=300, copies=2)
        self.assertEqual(response.status, 202, data)
        self.assertEqual(json.loads(data), {"job": "PT_2430PC-42"})
        args = self.lp_args()
        self.assertEqual(args, ["-d", "PT_2430PC", "-t", "label", "-n", "2",
                                "-o", "PageSize=Custom.34x120", "-"])
        with open(os.path.join(self.fake_dir, "lp.stdin"), "rb") as handle:
            pdf = handle.read()
        self.assertTrue(pdf.startswith(b"%PDF-1.4"))
        self.assertIn(b"/MediaBox [0 0 34 120]", pdf)
        self.assertIn(b"/Width 300 /Height 85", pdf)
        self.assertTrue(pdf.rstrip().endswith(b"%%EOF"))

    def test_pdf_xref_offsets_are_correct(self):
        bits = bytes(range(256)) * 4
        pdf = server.build_pdf(bits, 90, 85, 34, 36)
        xref_at = int(pdf.rsplit(b"startxref\n", 1)[1].split(b"\n")[0])
        self.assertTrue(pdf[xref_at:].startswith(b"xref\n"))
        entries = pdf[xref_at:].split(b"\n")[3:8]
        for number, entry in enumerate(entries, start=1):
            offset = int(entry.split()[0])
            self.assertTrue(pdf[offset:].startswith(f"{number} 0 obj".encode()))
        stream = pdf.split(b"stream\n", 1)[1].split(b"\nendstream", 1)[0]
        self.assertEqual(zlib.decompress(stream), bits)

    def test_lp_failure_returns_502(self):
        open(os.path.join(self.fake_dir, "lp.fail"), "w").close()
        response, data = self.post_job()
        self.assertEqual(response.status, 502)
        self.assertIn("printer offline", json.loads(data)["error"])

    def test_rejects_wrong_content_type(self):
        response, _ = self.post_job(content_type="application/x-www-form-urlencoded")
        self.assertEqual(response.status, 415)
        self.assertFalse(os.path.exists(os.path.join(self.fake_dir, "lp.args")))

    def test_rejects_invalid_jobs(self):
        cases = [
            dict(tape=13),                 # unknown tape
            dict(width=301),               # not a multiple of 5 dots
            dict(width=85),                # shorter than the PPD minimum (36 pt)
            dict(width=3605),              # longer than the maximum
            dict(copies=0),
            dict(copies=51),
            dict(body=b"\x00" * 10),       # wrong bitmap size
        ]
        for case in cases:
            response, data = self.post_job(**case)
            self.assertEqual(response.status, 400, (case, data))
        response, _ = self.request("POST", "/api/jobs?tape=12&width=abc", b"",
                                   {"Content-Type": server.BITMAP_TYPE})
        self.assertEqual(response.status, 400)
        self.assertFalse(os.path.exists(os.path.join(self.fake_dir, "lp.args")))

    def test_rejects_oversized_body(self):
        response, _ = self.request("POST", "/api/jobs?tape=12&width=300", b"x" * 300_000,
                                   {"Content-Type": server.BITMAP_TYPE})
        self.assertEqual(response.status, 413)


class ConfigTest(unittest.TestCase):
    def test_from_env(self):
        cfg = server.Config.from_env({"LABEL_PRINTER": "P", "LABEL_LISTEN": "[::]:9000",
                                      "LABEL_CUPS_SERVER": "cups:631"})
        self.assertEqual((cfg.printer, cfg.host, cfg.port), ("P", "::", 9000))
        self.assertEqual(cfg.cups_args(), ["-h", "cups:631"])

    def test_tape_dots(self):
        self.assertEqual([server.tape_dots(p) for p in (17, 26, 34, 51, 68)],
                         [42, 65, 85, 127, 170])


if __name__ == "__main__":
    unittest.main()
