"""Real-socket transport behaviour: error responses, timeouts and success all release their resources (no ResourceWarning)."""

from __future__ import annotations

import gc
import ssl
import threading
import time
import unittest
import urllib.error
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from heimdall.contracts import HeimdallError
from heimdall.data_access.http import (
    HttpClient,
    TransportInterrupted,
    TransportTimeout,
    urllib_transport,
)


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path.startswith("/slow"):
            time.sleep(0.5)
            # This client intentionally abandons the connection after 0.1 s.
            # Avoid writing into the expected closed socket.
            self.close_connection = True
            return
        code = 502 if self.path.startswith("/bad") else 429 if self.path.startswith("/limit") else 200
        body = b"<html>Proxy Error</html>" if code != 200 else b"SIMPLE  =                    T"
        self.send_response(code)
        if code == 429:
            self.send_header("Retry-After", "7")
        self.send_header("Content-Length", str(len(body) + 1 if self.path.startswith("/short") else len(body)))
        self.end_headers()
        self.wfile.write(body)


class TransportCleanupTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.httpd.daemon_threads = True
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def test_repeated_error_responses_timeouts_and_successes_close_their_resources(self):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", ResourceWarning)
            for _ in range(25):
                r = urllib_transport("GET", self.base + "/bad", None, {}, 5.0)
                self.assertEqual((r.status, r.body), (502, b"<html>Proxy Error</html>"))
            r = urllib_transport("GET", self.base + "/limit", None, {}, 5.0)
            self.assertEqual((r.status, r.headers.get("Retry-After")), (429, "7"))
            for _ in range(5):
                self.assertEqual(urllib_transport("GET", self.base + "/ok", None, {}, 5.0).status, 200)
            with self.assertRaises(TransportTimeout):
                urllib_transport("GET", self.base + "/slow", None, {}, 0.1)
            gc.collect()
        leaks = [w for w in caught if issubclass(w.category, ResourceWarning)]
        self.assertEqual(leaks, [], [str(w.message) for w in leaks])

    def test_partial_reads_cannot_enter_the_cache_as_success(self):
        for limit in [None, 200]:
            with self.assertRaises(TransportInterrupted):
                urllib_transport("GET", self.base + "/short", None, {}, 2.0, max_bytes=limit)
        overflow = urllib_transport("GET", self.base + "/ok", None, {}, 2.0, max_bytes=4)
        self.assertEqual(overflow.body, b"SIMPL")
        bounded = urllib_transport("GET", self.base + "/ok", None, {}, 2.0, max_bytes=200)
        self.assertTrue(bounded.body.endswith(b"T"))


class ArchiveConnectionTests(unittest.TestCase):
    def test_only_interrupted_transfers_retry_and_details_never_include_secrets(self):
        from heimdall.context.health import probe_one

        url = "https://user:secret@archive.invalid/file?private=secret"
        for failure, kind, attempts in [
            (ssl.SSLEOFError("secret"), "INTERRUPTED", 3),
            (ssl.SSLCertVerificationError("secret"), "CERTIFICATE_FAILED", 1),
            (ssl.SSLError("secret"), "TLS_FAILURE", 1),
        ]:
            for exc in [failure, urllib.error.URLError(failure)]:
                with self.subTest(exc=exc), patch("urllib.request.urlopen", side_effect=exc) as open_url:
                    delays = []
                    c = HttpClient("test", 5, 2, sleep=delays.append)
                    with self.assertRaises(HeimdallError) as error:
                        c.request("GET", url)
                    self.assertEqual(open_url.call_count, attempts)
                    self.assertEqual(delays, [1.0, 2.0] if attempts == 3 else [])
                    self.assertEqual(error.exception.info.detail["connection"], kind)
                    self.assertNotIn("secret", repr(error.exception.info))
                    for call in open_url.call_args_list:
                        self.assertEqual(call.kwargs["context"].verify_mode, ssl.CERT_REQUIRED)
                        self.assertTrue(call.kwargs["context"].check_hostname)
                    health = probe_one("test", "GET", url, None, None)
                    self.assertEqual(health["classification"], kind)
                    self.assertNotIn("secret", repr(health))


class ContextHealthTests(unittest.TestCase):
    def test_failures_are_classified_from_evidence(self):
        from heimdall.context.health import context_health
        from heimdall.data_access.http import HttpResponse, TransportUnreachable

        def transport(method, url, data, headers, timeout):
            if "gea.esac" in url:
                raise TransportTimeout("timed out")
            if "ssd-api" in url:
                raise TransportUnreachable("[Errno 8] nodename nor servname provided, or not known")
            if b"catwise" in (data or b""):
                return HttpResponse(502, b"<html>Proxy Error</html>")
            return HttpResponse(200, b"source_id\n1\n")
        h = context_health(transport=transport)
        got = {r["service"]: r["classification"] for r in h["services"]}
        self.assertEqual(got, {"gaia_dr3@IRSA": "OK", "gaia_dr3@ESA": "TIMEOUT", "catwise2020@IRSA": "UPSTREAM_HTTP_5XX", "jpl_sb_ident": "DNS_FAILURE"})


if __name__ == "__main__":
    unittest.main()
