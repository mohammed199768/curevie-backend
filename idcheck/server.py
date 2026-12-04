"""
Reads the machine-readable zone (MRZ) of an ID card or passport photo with FastMRZ.

Internal service: only the backend container calls it, on the private Docker network.
  POST /read   body = raw image bytes (JPEG/PNG/WebP)  ->  200 { found, mrz_text, mrz_type, quality }
  GET  /health                                       ->  200 { ok: true }
The backend re-checks the text itself; this service never stores the image.
"""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np
from fastmrz import FastMRZ

MAX_BYTES = 21 * 1024 * 1024  # above the backend upload limit (20 MB): every accepted upload is read
MAX_SIDE = 2400  # larger photos are scaled down first: same result, much less work
WORKERS = int(os.environ.get("IDCHECK_WORKERS", "2"))

reader = FastMRZ()
slots = threading.BoundedSemaphore(WORKERS)


def decode(data):
    image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return None
    height, width = image.shape[:2]
    scale = MAX_SIDE / max(height, width)
    if scale < 1:
        image = cv2.resize(image, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_AREA)
    return image


def quality(image):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    height, width = gray.shape[:2]
    return {
        "width": int(width),
        "height": int(height),
        # Variance of the Laplacian: low values mean a blurry photo.
        "sharpness": round(float(cv2.Laplacian(gray, cv2.CV_64F).var()), 1),
        # Share of almost-white pixels: high values mean glare or an over-exposed photo.
        "glare": round(float((gray > 245).mean()), 3),
    }


def read(data):
    image = decode(data)
    if image is None:
        return {"found": False, "reason": "NOT_AN_IMAGE"}
    with slots:
        details = reader.get_details(image, input_type="numpy")
    # The MRZ text is returned even when its check digits fail: the backend decides, so it can tell
    # "not an ID" apart from "an ID whose numbers do not add up".
    found = bool(details.get("mrz_text"))
    return {
        "found": found,
        "mrz_text": details.get("mrz_text") if found else None,
        "mrz_type": details.get("mrz_type") if found else None,
        "quality": quality(image),
    }


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"ok": True})
        return self._send(404, {"error": "NOT_FOUND"})

    def do_POST(self):
        if self.path != "/read":
            return self._send(404, {"error": "NOT_FOUND"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BYTES:
            return self._send(413, {"error": "BAD_SIZE"})
        try:
            return self._send(200, read(self.rfile.read(length)))
        except Exception as err:  # one bad image must never stop the service
            return self._send(500, {"error": "READ_FAILED", "message": str(err)[:200]})

    def log_message(self, *args):  # no request log: image names and timing are not needed
        return


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8000"))), Handler).serve_forever()
