"""MRK-87: upload s tvrdým limitem i bez `Content-Length` (chunked) – 413 dřív, než se načte celé tělo."""
import asyncio
import os
import sys
import unittest
from unittest.mock import patch

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if TESTS_DIR not in sys.path:
    sys.path.insert(0, TESTS_DIR)

from upload_limits import UploadTooLarge  # noqa: E402
from starlette.requests import Request  # noqa: E402

import replay_fixtures as fx  # noqa: E402
import upload_limits  # noqa: E402
import wot_replay_service as wrs  # noqa: E402
from test_wot_replays import ReplayApiBase  # noqa: E402


def _request(chunks, headers=()):
    """ASGI požadavek, který posílá `chunks` po částech; vrací (request, počet přečtených částí)."""
    sent = {"n": 0}

    async def receive():
        i = sent["n"]
        sent["n"] += 1
        if i < len(chunks):
            return {"type": "http.request", "body": chunks[i], "more_body": i < len(chunks) - 1}
        return {"type": "http.disconnect"}

    scope = {"type": "http", "method": "POST", "path": "/x", "headers": [(k.encode(), v.encode()) for k, v in headers]}
    return Request(scope, receive), sent


class ReadBodyLimitedTestCase(unittest.TestCase):
    def run_read(self, req, limit):
        return asyncio.run(upload_limits.read_body_limited(req, limit, "Moc velké."))

    def test_small_body_is_read_whole(self):
        req, _ = _request([b"ab", b"cd"])
        self.assertEqual(self.run_read(req, 10), b"abcd")

    def test_chunked_over_limit_stops_early(self):
        req, sent = _request([b"x" * 4] * 100)  # 400 B bez Content-Length
        with self.assertRaises(UploadTooLarge) as ctx:
            self.run_read(req, 10)
        self.assertEqual(ctx.exception.status_code, 413)
        self.assertEqual(ctx.exception.detail, {"error": "invalid_file", "message": "Moc velké."})
        self.assertEqual(sent["n"], 3, "přečteno jen 12 B (3 části), ne celých 400")

    def test_declared_length_over_limit_reads_nothing(self):
        req, sent = _request([b"x" * 50], headers=[("content-length", "50")])
        with self.assertRaises(UploadTooLarge):
            self.run_read(req, 10)
        self.assertEqual(sent["n"], 0)

    def test_lying_content_length_is_still_capped(self):
        req, _ = _request([b"x" * 8] * 5, headers=[("content-length", "5")])
        with self.assertRaises(UploadTooLarge):
            self.run_read(req, 10)


class ChunkedUploadApiTestCase(ReplayApiBase):
    def test_chunked_replay_over_limit_is_413_and_stores_nothing(self):
        self.login()

        def body():
            for i in range(0, len(fx.PROGETTO), 64):
                yield fx.PROGETTO[i:i + 64]

        with patch.object(wrs, "MAX_BYTES", 100):
            r = self.client.post("/wot/replays", params={"filename": "big.wotreplay"}, content=body(),
                                 headers={"Content-Type": "application/octet-stream"})
        self.assertNotIn("content-length", {k.lower() for k in r.request.headers})
        self.assertEqual(r.status_code, 413, r.text)
        self.assertEqual(r.json()["detail"]["error"], "invalid_file")
        self.assertEqual(self.replay_files(), [])

    def test_chunked_replay_within_limit_uploads(self):
        self.login()

        def body():
            yield fx.PROGETTO[:100]
            yield fx.PROGETTO[100:]

        # endpoint čte tělo po částech s limitem, nikdy celé přes request.body() (TestClient posílá tělo najednou,
        # takže brzké ukončení ukazuje ReadBodyLimitedTestCase)
        with patch("starlette.requests.Request.body", side_effect=AssertionError("request.body() bez limitu")):
            r = self.client.post("/wot/replays", params={"filename": "20260914_2015_italy-It13_Progetto_M35_mod_46_18_cliff.wotreplay"},
                                 content=body(), headers={"Content-Type": "application/octet-stream"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["parser_status"], "parsed")


if __name__ == "__main__":
    unittest.main()
