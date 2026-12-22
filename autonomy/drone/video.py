"""Simulated live video downlink: synthetic field view + HUD, served as MJPEG.

The customer requirement is "share live video streaming" so the operator can
watch the spray run from the web app.  On the aircraft the Pi takes frames from
the gimbal camera (``/dev/video0``); there is no camera and no GPU in this
environment (SPEC section 6/8), so :class:`FieldViewRenderer` draws a plausible
downward-forward view of a crop field with Pillow instead -- perspective crop
rows that scroll with the drone's real position and swing with its heading, a
spray plume when the boom is on, and the same HUD the real feed will carry.

Swapping in the real camera means replacing :class:`FrameSource` with one that
pulls from V4L2; :class:`MjpegServer` and the HUD stay as they are.

Served endpoints (default port 8081):
    /                 small viewer page
    /stream.mjpg      multipart/x-mixed-replace MJPEG stream
    /snapshot.jpg     single frame
    /status.json      the telemetry the HUD is drawing
"""

from __future__ import annotations

import abc
import io
import json
import math
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from PIL import Image, ImageDraw, ImageFont

__all__ = ["VideoConfig", "FrameSource", "FieldViewRenderer", "MjpegServer", "VideoStream"]


@dataclass
class VideoConfig:
    width: int = 640
    height: int = 360
    fps: float = 8.0
    host: str = "0.0.0.0"
    port: int = 8081
    jpeg_quality: int = 70
    title: str = "HecTerra spray drone"
    row_spacing_m: float = 4.0        # crop row spacing drawn on the ground
    camera_fov_deg: float = 70.0
    camera_tilt_deg: float = 45.0     # 90 = straight down


def _font(size: int) -> Any:
    try:
        return ImageFont.load_default(size=size)
    except TypeError:                       # very old Pillow
        return ImageFont.load_default()


class FrameSource(abc.ABC):
    """Interface a camera driver implements; the simulator renders instead."""

    @abc.abstractmethod
    def frame(self, telemetry: dict) -> Image.Image:
        ...


class FieldViewRenderer(FrameSource):
    """Draws a synthetic crop-field view with a flight HUD."""

    SKY = (104, 148, 196)
    HORIZON_HAZE = (168, 192, 214)
    CROP_DARK = (38, 84, 36)
    CROP_LIGHT = (74, 132, 56)
    SOIL = (112, 92, 64)

    def __init__(self, config: VideoConfig | None = None) -> None:
        self.cfg = config or VideoConfig()
        self.f_small = _font(13)
        self.f_big = _font(18)

    # -- geometry -------------------------------------------------------
    def _horizon_y(self) -> float:
        return self.cfg.height * 0.30

    def _ground_y(self, distance_m: float, alt_m: float) -> float:
        """Screen row for a point ``distance_m`` ahead on the ground."""
        h = max(alt_m, 0.5)
        hy = self._horizon_y()
        focal = self.cfg.height * 0.9
        return hy + focal * h / max(distance_m, h * 0.25)

    # -- drawing ---------------------------------------------------------
    def frame(self, t: dict) -> Image.Image:
        cfg = self.cfg
        w, h = cfg.width, cfg.height
        img = Image.new("RGB", (w, h), self.SKY)
        d = ImageDraw.Draw(img)

        alt = float(t.get("alt_agl_m", 0.0) or 0.0)
        heading = float(t.get("heading_deg", 0.0) or 0.0)
        speed = float(t.get("groundspeed_mps", 0.0) or 0.0)
        spraying = bool(t.get("sprayer_on", False))
        lat = float(t.get("lat", 0.0) or 0.0)
        lon = float(t.get("lon", 0.0) or 0.0)

        hy = self._horizon_y()
        # sky gradient
        for y in range(int(hy)):
            k = y / max(hy, 1.0)
            d.line(
                [(0, y), (w, y)],
                fill=tuple(
                    int(self.SKY[i] + (self.HORIZON_HAZE[i] - self.SKY[i]) * k) for i in range(3)
                ),
            )
        # ground
        d.rectangle([0, int(hy), w, h], fill=self.CROP_DARK)

        # --- crop rows receding to the horizon --------------------------
        # distance of the first row ahead, scrolled by the along-track position
        along = (lat * 111_320.0 + lon * 1000.0) % cfg.row_spacing_m
        band = 0
        dist = cfg.row_spacing_m - along
        y_prev = h
        while dist < 400.0 and y_prev > hy + 1:
            y = self._ground_y(dist, alt)
            if y < h:
                colour = self.CROP_LIGHT if band % 2 == 0 else self.CROP_DARK
                d.rectangle([0, int(y), w, int(y_prev)], fill=colour)
                y_prev = y
            band += 1
            dist += cfg.row_spacing_m

        # --- row direction: converging lines, rotated by heading ---------
        vanish_x = w / 2 - math.sin(math.radians(heading)) * w * 0.35
        for k in range(-8, 9):
            x_bottom = w / 2 + k * (w / 7.0)
            d.line([(vanish_x, hy), (x_bottom, h)], fill=(30, 66, 28), width=1)

        # --- field edge / headland strip ---------------------------------
        y_edge = self._ground_y(120.0, alt)
        if hy < y_edge < h:
            d.rectangle([0, int(y_edge) - 4, w, int(y_edge) + 4], fill=self.SOIL)

        # --- spray plume --------------------------------------------------
        if spraying:
            plume = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            pd = ImageDraw.Draw(plume)
            base_y = h - 6
            for i in range(14):
                k = i / 13.0
                x0 = w * (0.18 + 0.02 * k)
                x1 = w * (0.82 - 0.02 * k)
                y0 = base_y - k * h * 0.22
                pd.line([(x0, y0), (x1, y0)], fill=(226, 240, 255, int(120 * (1 - k))), width=2)
            img = Image.alpha_composite(img.convert("RGBA"), plume).convert("RGB")
            d = ImageDraw.Draw(img)

        self._hud(d, t, alt, speed, heading, spraying)
        return img

    def _hud(self, d: ImageDraw.ImageDraw, t: dict, alt: float, speed: float,
             heading: float, spraying: bool) -> None:
        w, h = self.cfg.width, self.cfg.height
        bar = 26
        d.rectangle([0, 0, w, bar], fill=(14, 20, 16))
        d.rectangle([0, h - bar, w, h], fill=(14, 20, 16))

        mode = str(t.get("mode", "?"))
        armed = "ARMED" if t.get("armed") else "DISARMED"
        batt = float(t.get("battery_remaining_pct", 0.0) or 0.0)
        volts = float(t.get("battery_voltage_v", 0.0) or 0.0)
        seq = t.get("mission_seq", 0)
        tank = t.get("tank_ml")
        phase = t.get("phase", "")

        d.text((6, 6), f"{self.cfg.title}  |  {mode}  {armed}", font=self.f_small,
               fill=(220, 235, 220))
        batt_col = (120, 230, 120) if batt > 40 else ((240, 200, 80) if batt > 20 else (240, 90, 90))
        d.text((w - 150, 6), f"BATT {batt:4.0f}%  {volts:4.1f}V", font=self.f_small, fill=batt_col)

        d.text((6, h - bar + 6),
               f"ALT {alt:5.1f}m   GS {speed:4.1f}m/s   HDG {heading:5.1f}   WP {seq}",
               font=self.f_small, fill=(220, 235, 220))
        spray_col = (90, 220, 255) if spraying else (120, 130, 125)
        d.text((w - 118, h - bar + 6), "SPRAY ON" if spraying else "SPRAY OFF",
               font=self.f_small, fill=spray_col)

        # left-hand altitude tape
        d.text((8, bar + 8), f"{alt:0.1f} m", font=self.f_big, fill=(235, 245, 235))
        for i in range(6):
            y = bar + 36 + i * 18
            d.line([(10, y), (22 if i % 2 else 30, y)], fill=(210, 225, 210), width=1)

        # crosshair
        cx, cy = w // 2, h // 2
        d.line([(cx - 14, cy), (cx - 4, cy)], fill=(240, 240, 240), width=1)
        d.line([(cx + 4, cy), (cx + 14, cy)], fill=(240, 240, 240), width=1)
        d.line([(cx, cy - 14), (cx, cy - 4)], fill=(240, 240, 240), width=1)
        d.line([(cx, cy + 4), (cx, cy + 14)], fill=(240, 240, 240), width=1)

        if tank is not None:
            pct = max(0.0, min(1.0, float(tank) / 30_000.0))
            x0, y0, x1, y1 = w - 26, bar + 10, w - 12, bar + 110
            d.rectangle([x0, y0, x1, y1], outline=(200, 215, 200))
            fill_top = y1 - (y1 - y0 - 2) * pct
            if fill_top <= y1 - 2:
                d.rectangle([x0 + 2, fill_top, x1 - 2, y1 - 1], fill=(70, 160, 230))
            d.text((w - 58, y1 + 4), f"{float(tank) / 1000.0:4.1f}L", font=self.f_small,
                   fill=(210, 225, 230))
        if phase:
            d.text((cx - 60, bar + 8), str(phase), font=self.f_small, fill=(255, 225, 150))


class MjpegServer:
    """Threading HTTP server that hands out the newest rendered frame."""

    def __init__(self, stream: "VideoStream") -> None:
        self.stream = stream
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> int:
        stream = self.stream
        cfg = stream.cfg

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):            # keep the console quiet
                pass

            def _no_cache(self) -> None:
                self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
                self.send_header("Pragma", "no-cache")

            def do_GET(self):                          # noqa: N802 (http.server API)
                path = self.path.split("?")[0]
                if path in ("/", "/index.html"):
                    body = _VIEWER_HTML.format(title=cfg.title).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif path == "/snapshot.jpg":
                    jpg = stream.latest_jpeg()
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(len(jpg)))
                    self._no_cache()
                    self.end_headers()
                    self.wfile.write(jpg)
                elif path == "/status.json":
                    body = json.dumps(stream.latest_telemetry()).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self._no_cache()
                    self.end_headers()
                    self.wfile.write(body)
                elif path == "/stream.mjpg":
                    self.send_response(200)
                    self.send_header(
                        "Content-Type", "multipart/x-mixed-replace; boundary=frame"
                    )
                    self._no_cache()
                    self.end_headers()
                    try:
                        while stream.running:
                            jpg = stream.wait_for_frame(timeout=2.0)
                            if jpg is None:
                                continue
                            self.wfile.write(b"--frame\r\n")
                            self.wfile.write(b"Content-Type: image/jpeg\r\n")
                            self.wfile.write(
                                f"Content-Length: {len(jpg)}\r\n\r\n".encode()
                            )
                            self.wfile.write(jpg)
                            self.wfile.write(b"\r\n")
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                else:
                    self.send_error(404)

        self._httpd = ThreadingHTTPServer((cfg.host, cfg.port), Handler)
        self._httpd.daemon_threads = True
        port = self._httpd.server_address[1]
        self._thread = threading.Thread(
            target=self._httpd.serve_forever, name="video-http", daemon=True
        )
        self._thread.start()
        return port

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=3.0)
            self._thread = None


class VideoStream:
    """Renders frames at a fixed rate and serves them over HTTP.

    ``telemetry_fn`` returns the dict the HUD draws: the drone agent passes a
    merged flight-state + tank + phase dict.
    """

    def __init__(
        self,
        telemetry_fn: Callable[[], dict],
        config: VideoConfig | None = None,
        source: FrameSource | None = None,
    ) -> None:
        self.cfg = config or VideoConfig()
        self.telemetry_fn = telemetry_fn
        self.source = source or FieldViewRenderer(self.cfg)
        self.server = MjpegServer(self)
        self.running = False
        self.frames_rendered = 0
        self.port = self.cfg.port
        self._latest: bytes = b""
        self._latest_telemetry: dict = {}
        self._new_frame = threading.Condition()
        self._thread: threading.Thread | None = None

    # -- lifecycle -------------------------------------------------------
    def start(self, serve: bool = True) -> int:
        if self.running:
            return self.port
        self.running = True
        self.render_once()
        if serve:
            self.port = self.server.start()
        self._thread = threading.Thread(target=self._loop, name="video-render", daemon=True)
        self._thread.start()
        return self.port

    def stop(self) -> None:
        self.running = False
        with self._new_frame:
            self._new_frame.notify_all()
        if self._thread is not None:
            self._thread.join(timeout=3.0)
            self._thread = None
        self.server.stop()

    @property
    def url(self) -> str:
        host = "127.0.0.1" if self.cfg.host in ("0.0.0.0", "") else self.cfg.host
        return f"http://{host}:{self.port}/stream.mjpg"

    # -- rendering --------------------------------------------------------
    def render_once(self) -> bytes:
        try:
            telemetry = dict(self.telemetry_fn() or {})
        except Exception:
            telemetry = {}
        img = self.source.frame(telemetry)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=self.cfg.jpeg_quality)
        jpg = buf.getvalue()
        with self._new_frame:
            self._latest = jpg
            self._latest_telemetry = telemetry
            self.frames_rendered += 1
            self._new_frame.notify_all()
        return jpg

    def _loop(self) -> None:
        period = 1.0 / max(self.cfg.fps, 0.5)
        while self.running:
            t0 = time.monotonic()
            try:
                self.render_once()
            except Exception:                            # never kill the stream
                pass
            time.sleep(max(0.0, period - (time.monotonic() - t0)))

    def latest_jpeg(self) -> bytes:
        with self._new_frame:
            return self._latest or b""

    def latest_telemetry(self) -> dict:
        with self._new_frame:
            return dict(self._latest_telemetry)

    def wait_for_frame(self, timeout: float = 2.0) -> bytes | None:
        with self._new_frame:
            if not self._new_frame.wait(timeout):
                return self._latest or None
            return self._latest or None


_VIEWER_HTML = """<!doctype html>
<html><head><meta charset="utf-8"><title>{title} - live</title>
<style>body{{background:#101412;color:#dfe;font-family:system-ui,sans-serif;margin:0;
padding:16px}}img{{max-width:100%;border:1px solid #2a3}}h1{{font-size:16px}}</style>
</head><body><h1>{title} - live downlink (simulated)</h1>
<img src="/stream.mjpg" alt="live"><p><a style="color:#8df" href="/status.json">status.json</a>
 &middot; <a style="color:#8df" href="/snapshot.jpg">snapshot.jpg</a></p></body></html>"""


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    state = {"alt_agl_m": 3.0, "groundspeed_mps": 5.0, "heading_deg": 0.0,
             "battery_remaining_pct": 82.0, "battery_voltage_v": 48.1, "mode": "AUTO",
             "armed": True, "sprayer_on": True, "mission_seq": 7, "tank_ml": 21000.0,
             "lat": 18.5204, "lon": 73.8567, "phase": "spraying"}

    def telem() -> dict:
        state["heading_deg"] = (state["heading_deg"] + 3.0) % 360
        state["lat"] += 0.00002
        state["tank_ml"] = max(0.0, state["tank_ml"] - 40)
        return state

    stream = VideoStream(telem, VideoConfig(port=8081))
    port = stream.start()
    print(f"serving on http://127.0.0.1:{port}/  (ctrl-c to stop)")
    try:
        while True:
            time.sleep(1)
            print("frames:", stream.frames_rendered, "bytes:", len(stream.latest_jpeg()))
    except KeyboardInterrupt:
        stream.stop()
