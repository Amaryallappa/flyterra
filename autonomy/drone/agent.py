"""The drone companion-computer agent -- the process that runs on the Pi/Jetson.

Responsibilities:

* build a flight backend from config (``sim`` here, ``mavlink`` on the aircraft);
* own the 30 L tank model and the live-video downlink;
* run the job state machine of SPEC section 3 through :mod:`drone.sortie`;
* expose a local operator interface -- HTTP for request/response commands and a
  WebSocket that streams telemetry at ~2 Hz and accepts the same commands --
  so everything an operator can do from Mission Planner over telemetry
  (arm, takeoff, goto, mode, mission upload/download, RTL, sprayer, servos,
  params) is reachable from the web app too.

Where the jobs come from: SPEC section 3 says the drone and the station hand off
through the database only.  :class:`JobSource` is that seam.  A Supabase-backed
source (polling ``operations`` / ``bookings`` and writing ``station_ready`` /
``drone_*`` flags) is supplied by the station/web side; :class:`FileJobSource`
here is a working local stand-in that reads a JSON job file, so the agent runs
end to end with no database.

Run it::

    python -m drone.agent --config drone/agent.config.json
    python -m drone.agent --demo          # fly the built-in demo job
"""

from __future__ import annotations

import argparse
import json
import os
import threading
import time
from dataclasses import asdict, dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from drone.backend import (
    DroneState,
    FlightBackend,
    MissionItem,
    format_waypoints_text,
    parse_waypoints_text,
)
from drone.sortie import JobResult, Phase, SortieHooks, SortieRunner, SprayPlan
from drone.tank import SprayTank, TankConfig

__all__ = ["AgentConfig", "DroneAgent", "JobSource", "FileJobSource", "main"]


# --------------------------------------------------------------------------
# configuration
# --------------------------------------------------------------------------
@dataclass
class AgentConfig:
    # identity
    drone_id: str = "drone-001"
    station_id: str = "station-001"

    # backend
    backend: str = "sim"                      # 'sim' | 'mavlink'
    device: str = "tcp:127.0.0.1:5760"
    baud: int = 921_600
    time_multiplier: float = 1.0              # sim only
    home_lat: float = 18.5204
    home_lon: float = 73.8567

    # tank / spray defaults (operator settings override per job)
    tank_capacity_ml: float = 30_000.0
    swath_m: float = 4.0
    ml_per_acre: float = 10_000.0
    spray_alt_m: float = 3.0
    spray_speed_mps: float = 5.0
    transit_alt_m: float = 25.0
    transit_speed_mps: float = 10.0

    # local operator interface
    http_host: str = "0.0.0.0"
    http_port: int = 8080
    ws_port: int = 8082
    telemetry_hz: float = 2.0
    api_token: str = ""                       # optional shared secret

    # video downlink
    video_enabled: bool = True
    video_port: int = 8081
    video_fps: float = 8.0

    # job source
    job_file: str = ""
    job_poll_s: float = 5.0

    @classmethod
    def from_dict(cls, d: dict) -> "AgentConfig":
        known = {f for f in cls.__dataclass_fields__}
        return cls(**{k: v for k, v in d.items() if k in known})

    @classmethod
    def load(cls, path: str | None = None) -> "AgentConfig":
        """File first, then ``DRONE_*`` environment variables on top."""
        data: dict = {}
        path = path or os.environ.get("DRONE_CONFIG", "")
        if path and os.path.exists(path):
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        cfg = cls.from_dict(data)
        for f_name, f in cls.__dataclass_fields__.items():
            env = os.environ.get("DRONE_" + f_name.upper())
            if env is None:
                continue
            t = f.type
            try:
                if t is bool or t == "bool":
                    setattr(cfg, f_name, env.strip().lower() in ("1", "true", "yes", "on"))
                elif t is int or t == "int":
                    setattr(cfg, f_name, int(env))
                elif t is float or t == "float":
                    setattr(cfg, f_name, float(env))
                else:
                    setattr(cfg, f_name, env)
            except ValueError:
                pass
        return cfg

    def to_dict(self) -> dict:
        return asdict(self)


# --------------------------------------------------------------------------
# job source
# --------------------------------------------------------------------------
class JobSource:
    """Where the next spray job comes from, and how the station handshake runs.

    The production implementation talks to Supabase (SPEC section 4); this base
    class defines the contract so the agent never imports a database driver.
    """

    def next_job(self) -> SprayPlan | None:
        """Return a plan when the station says it is ready, else None."""
        return None

    def hooks(self, plan: SprayPlan, agent: "DroneAgent") -> SortieHooks:
        return SortieHooks()

    def report(self, plan: SprayPlan, result: JobResult) -> None:
        """Write the outcome back (operations row, flight log, payment trigger)."""


class FileJobSource(JobSource):
    """Reads one job from a JSON file and fills the tank on request.

    File format (all three mission lists may be ``.waypoints`` text or arrays of
    mission-item objects)::

        {"job_id": "...", "home_lat": .., "home_lon": ..,
         "spray_path": "QGC WPL 110\\n...", "base_to_field": [...],
         "field_to_base": [...], "swath_m": 4, "ml_per_acre": 10000}
    """

    def __init__(self, path: str, tank: SprayTank) -> None:
        self.path = path
        self.tank = tank
        self._done = False

    @staticmethod
    def _items(value: Any) -> list[MissionItem]:
        if not value:
            return []
        if isinstance(value, str):
            return parse_waypoints_text(value)
        return [MissionItem.from_dict(v) for v in value]

    def next_job(self) -> SprayPlan | None:
        if self._done or not os.path.exists(self.path):
            return None
        with open(self.path, "r", encoding="utf-8") as fh:
            d = json.load(fh)
        self._done = True
        plan = SprayPlan(
            job_id=str(d.get("job_id", "file-job")),
            home_lat=float(d["home_lat"]),
            home_lon=float(d["home_lon"]),
            spray_path=self._items(d.get("spray_path")),
            base_to_field=self._items(d.get("base_to_field")),
            field_to_base=self._items(d.get("field_to_base")),
        )
        for key in ("spray_alt_m", "spray_speed_mps", "transit_alt_m", "transit_speed_mps",
                    "swath_m", "ml_per_acre", "takeoff_alt_m", "cleaning_flush_s"):
            if key in d:
                setattr(plan, key, float(d[key]))
        return plan

    def hooks(self, plan: SprayPlan, agent: "DroneAgent") -> SortieHooks:
        """Stand in for the base station: fill instantly, confirm instantly."""
        pending: dict[str, float] = {}

        def request_refill(req) -> None:
            pending["ml"] = req.requested_ml

        def wait_refill(timeout: float) -> bool:
            self.tank.fill_to(pending.get("ml", self.tank.capacity_ml))
            return True

        def wait_cleaning_water(timeout: float) -> bool:
            self.tank.fill_to(8_000.0)
            return True

        return SortieHooks(
            on_phase=agent.on_phase,
            request_refill=request_refill,
            wait_refill_done=wait_refill,
            wait_cleaning_water=wait_cleaning_water,
            report_cleaning_complete=lambda: agent.log("cleaning complete reported"),
            on_status=agent.log,
        )

    def report(self, plan: SprayPlan, result: JobResult) -> None:
        out = os.path.splitext(self.path)[0] + ".result.json"
        with open(out, "w", encoding="utf-8") as fh:
            json.dump(result.to_dict(), fh, indent=2)


# --------------------------------------------------------------------------
# the agent
# --------------------------------------------------------------------------
class DroneAgent:
    def __init__(self, config: AgentConfig | None = None,
                 backend: FlightBackend | None = None,
                 tank: SprayTank | None = None) -> None:
        self.cfg = config or AgentConfig()
        self.tank = tank or SprayTank(
            TankConfig(capacity_ml=self.cfg.tank_capacity_ml), start_ml=0.0
        )
        self.backend = backend or self._build_backend()
        self.phase: Phase = Phase.IDLE
        self.phase_info: dict = {}
        self.current_job: str = ""
        self.last_result: JobResult | None = None
        self.runner: SortieRunner | None = None
        self.messages: list[str] = []
        self._lock = threading.RLock()
        self._running = False
        self._http: ThreadingHTTPServer | None = None
        self._http_thread: threading.Thread | None = None
        self._ws_server: Any = None
        self._ws_thread: threading.Thread | None = None
        self._job_thread: threading.Thread | None = None
        self.video = None
        if self.cfg.video_enabled:
            from drone.video import VideoConfig, VideoStream

            self.video = VideoStream(
                self.telemetry,
                VideoConfig(port=self.cfg.video_port, fps=self.cfg.video_fps),
            )

    # -- construction ----------------------------------------------------
    def _build_backend(self) -> FlightBackend:
        kind = self.cfg.backend.lower()
        if kind == "sim":
            from drone.sim_backend import SimBackend, SimConfig

            return SimBackend(
                SimConfig(
                    home_lat=self.cfg.home_lat,
                    home_lon=self.cfg.home_lon,
                    time_multiplier=self.cfg.time_multiplier,
                )
            )
        if kind == "mavlink":
            from drone.mavlink_backend import MavlinkBackend, MavlinkConfig

            return MavlinkBackend(MavlinkConfig(device=self.cfg.device, baud=self.cfg.baud))
        raise ValueError(f"unknown backend {self.cfg.backend!r} (use 'sim' or 'mavlink')")

    # -- lifecycle -------------------------------------------------------
    def start(self, serve: bool = True) -> None:
        if not self.backend.connect(timeout=30.0):
            raise RuntimeError(f"could not connect to {self.cfg.backend} backend")
        self._running = True
        if self.video is not None:
            self.video.start()
            self.log(f"video downlink on {self.video.url}")
        if serve:
            self._start_http()
            self._start_ws()
        self.log(f"agent {self.cfg.drone_id} ready, backend={self.cfg.backend}")

    def stop(self) -> None:
        self._running = False
        if self.runner is not None:
            self.runner.abort("agent shutting down")
        if self.video is not None:
            self.video.stop()
        if self._http is not None:
            self._http.shutdown()
            self._http.server_close()
            self._http = None
        if self._http_thread is not None:
            self._http_thread.join(timeout=3.0)
            self._http_thread = None
        if self._ws_server is not None:
            try:
                self._ws_server.shutdown()
            except Exception:
                pass
            self._ws_server = None
        if self._ws_thread is not None:
            self._ws_thread.join(timeout=3.0)
            self._ws_thread = None
        self.backend.close()

    def log(self, text: str) -> None:
        with self._lock:
            self.messages.append(f"[{time.strftime('%H:%M:%S')}] {text}")
            if len(self.messages) > 500:
                del self.messages[:200]
        print(f"[agent] {text}", flush=True)

    def on_phase(self, phase: Phase, info: dict) -> None:
        with self._lock:
            self.phase = phase
            self.phase_info = info
        self.log(f"phase {phase.value} {info}")

    # -- telemetry -------------------------------------------------------
    def telemetry(self) -> dict:
        st: DroneState = self.backend.get_state()
        d = st.to_dict()
        d.update(
            {
                "drone_id": self.cfg.drone_id,
                "station_id": self.cfg.station_id,
                "phase": self.phase.value,
                "job_id": self.current_job,
                "tank_ml": round(self.tank.volume_ml, 1),
                "tank_pct": round(self.tank.remaining_pct, 1),
                "tank_sensor_ml": round(self.tank.read_sensor_ml(), 1),
                "backend": self.cfg.backend,
                "ts": time.time(),
            }
        )
        if self.runner is not None:
            d["coverage_pct"] = round(self.runner.coverage.coverage_pct(), 2)
        return d

    def status(self) -> dict:
        return {
            "telemetry": self.telemetry(),
            "config": self.cfg.to_dict(),
            "phase_info": self.phase_info,
            "messages": self.messages[-20:],
            "last_result": self.last_result.to_dict() if self.last_result else None,
            "video_url": self.video.url if self.video else None,
        }

    # -- operator commands ------------------------------------------------
    def command(self, name: str, params: dict | None = None) -> dict:
        """Dispatch one operator command.  Shared by the HTTP and WS endpoints."""
        p = params or {}
        b = self.backend
        try:
            if name == "status":
                return {"ok": True, "status": self.status()}
            if name == "telemetry":
                return {"ok": True, "telemetry": self.telemetry()}
            if name == "arm":
                return {"ok": b.arm(force=bool(p.get("force", False)))}
            if name == "disarm":
                return {"ok": b.disarm(force=bool(p.get("force", False)))}
            if name == "mode":
                return {"ok": b.set_mode(str(p["mode"]))}
            if name == "takeoff":
                return {"ok": b.takeoff(float(p.get("alt_m", 10.0)))}
            if name == "goto":
                return {
                    "ok": b.goto(
                        float(p["lat"]), float(p["lon"]), float(p.get("alt_m", 10.0)),
                        groundspeed=(float(p["speed"]) if "speed" in p else None),
                    )
                }
            if name == "land":
                return {"ok": b.land()}
            if name == "rtl":
                return {"ok": b.rtl()}
            if name == "sprayer":
                return {"ok": b.set_sprayer(bool(p.get("on", False)))}
            if name == "servo":
                return {"ok": b.set_servo(int(p["channel"]), int(p["pwm"]))}
            if name == "mission_upload":
                items = (
                    parse_waypoints_text(p["waypoints"])
                    if "waypoints" in p
                    else [MissionItem.from_dict(i) for i in p["items"]]
                )
                return {"ok": b.upload_mission(items), "count": len(items)}
            if name == "mission_download":
                items = b.download_mission()
                return {
                    "ok": True,
                    "items": [i.as_dict() for i in items],
                    "waypoints": format_waypoints_text(items),
                }
            if name == "mission_clear":
                return {"ok": b.clear_mission()}
            if name == "mission_start":
                return {"ok": b.start_mission()}
            if name == "set_current":
                return {"ok": b.set_current_waypoint(int(p["seq"]))}
            if name == "param_get":
                return {"ok": True, "value": b.get_param(str(p["name"]))}
            if name == "param_set":
                return {"ok": b.set_param(str(p["name"]), float(p["value"]))}
            if name == "status_log":
                since = float(p.get("since", 0.0))
                return {"ok": True, "log": [s.to_dict() for s in b.status_log(since)]}
            if name == "tank":
                if "fill_ml" in p:
                    self.tank.fill_to(float(p["fill_ml"]))
                return {"ok": True, "tank": self.tank.status(self.cfg.ml_per_acre)}
            if name == "abort_job":
                if self.runner is not None:
                    self.runner.abort(str(p.get("reason", "operator abort")))
                    return {"ok": True}
                return {"ok": False, "error": "no job running"}
            return {"ok": False, "error": f"unknown command {name!r}"}
        except KeyError as exc:
            return {"ok": False, "error": f"missing parameter {exc}"}
        except Exception as exc:
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    # -- jobs --------------------------------------------------------------
    def run_job(self, plan: SprayPlan, hooks: SortieHooks | None = None) -> JobResult:
        with self._lock:
            if self.runner is not None:
                raise RuntimeError("a job is already running")
            self.current_job = plan.job_id
            self.runner = SortieRunner(self.backend, self.tank, plan, hooks)
        try:
            result = self.runner.run()
        finally:
            with self._lock:
                self.last_result = self.runner.result if self.runner else None
                self.runner = None
        self.log(
            f"job {plan.job_id} finished: completed={result.completed} "
            f"sorties={len(result.sorties)} cleaning={result.cleaning_complete}"
        )
        return result

    def serve_jobs(self, source: JobSource) -> None:
        """Poll the job source forever -- the drone side of the DB handshake."""
        while self._running:
            plan = None
            try:
                plan = source.next_job()
            except Exception as exc:
                self.log(f"job source error: {exc!r}")
            if plan is None:
                time.sleep(self.cfg.job_poll_s)
                continue
            self.log(f"picked up job {plan.job_id}")
            result = self.run_job(plan, source.hooks(plan, self))
            try:
                source.report(plan, result)
            except Exception as exc:
                self.log(f"job report failed: {exc!r}")

    # -- HTTP --------------------------------------------------------------
    def _authorised(self, headers) -> bool:
        if not self.cfg.api_token:
            return True
        return headers.get("X-Api-Token", "") == self.cfg.api_token

    def _start_http(self) -> None:
        agent = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_a):
                pass

            def _send(self, obj: Any, code: int = 200) -> None:
                body = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Api-Token")
                self.end_headers()
                self.wfile.write(body)

            def do_OPTIONS(self):                      # noqa: N802
                self._send({"ok": True})

            def do_GET(self):                          # noqa: N802
                path = self.path.split("?")[0]
                if path == "/health":
                    self._send({"ok": True, "drone_id": agent.cfg.drone_id,
                                "connected": agent.backend.connected})
                elif not agent._authorised(self.headers):
                    self._send({"ok": False, "error": "unauthorised"}, 401)
                elif path == "/telemetry":
                    self._send(agent.telemetry())
                elif path == "/status":
                    self._send(agent.status())
                elif path == "/mission":
                    self._send(agent.command("mission_download"))
                elif path == "/tank":
                    self._send(agent.command("tank"))
                else:
                    self._send({"ok": False, "error": "not found"}, 404)

            def do_POST(self):                         # noqa: N802
                if not agent._authorised(self.headers):
                    self._send({"ok": False, "error": "unauthorised"}, 401)
                    return
                length = int(self.headers.get("Content-Length", 0) or 0)
                try:
                    payload = json.loads(self.rfile.read(length) or b"{}")
                except json.JSONDecodeError as exc:
                    self._send({"ok": False, "error": f"bad JSON: {exc}"}, 400)
                    return
                path = self.path.split("?")[0]
                if path == "/command":
                    name = payload.pop("cmd", payload.pop("command", ""))
                    self._send(agent.command(str(name), payload))
                elif path == "/mission":
                    self._send(agent.command("mission_upload", payload))
                else:
                    self._send({"ok": False, "error": "not found"}, 404)

        self._http = ThreadingHTTPServer((self.cfg.http_host, self.cfg.http_port), Handler)
        self._http.daemon_threads = True
        self.cfg.http_port = self._http.server_address[1]
        self._http_thread = threading.Thread(
            target=self._http.serve_forever, name="agent-http", daemon=True
        )
        self._http_thread.start()
        self.log(f"HTTP API on http://{self.cfg.http_host}:{self.cfg.http_port}")

    # -- WebSocket ----------------------------------------------------------
    def _start_ws(self) -> None:
        from websockets.exceptions import ConnectionClosed
        from websockets.sync.server import serve

        agent = self
        period = 1.0 / max(agent.cfg.telemetry_hz, 0.2)

        def handler(conn) -> None:
            stop = threading.Event()

            def pump() -> None:
                while not stop.is_set() and agent._running:
                    try:
                        conn.send(json.dumps({"type": "telemetry",
                                              "data": agent.telemetry()}))
                    except Exception:
                        return
                    stop.wait(period)

            sender = threading.Thread(target=pump, name="agent-ws-tx", daemon=True)
            sender.start()
            try:
                while True:
                    raw = conn.recv()
                    try:
                        msg = json.loads(raw)
                    except (json.JSONDecodeError, TypeError):
                        conn.send(json.dumps({"type": "error", "error": "bad JSON"}))
                        continue
                    name = msg.get("cmd") or msg.get("command") or ""
                    params = msg.get("params") or {
                        k: v for k, v in msg.items() if k not in ("cmd", "command", "id")
                    }
                    reply = agent.command(str(name), params)
                    reply.update({"type": "ack", "cmd": name, "id": msg.get("id")})
                    conn.send(json.dumps(reply))
            except ConnectionClosed:
                pass
            except Exception as exc:
                agent.log(f"ws handler error: {exc!r}")
            finally:
                stop.set()

        self._ws_server = serve(handler, self.cfg.http_host, self.cfg.ws_port)
        self.cfg.ws_port = self._ws_server.socket.getsockname()[1]
        self._ws_thread = threading.Thread(
            target=self._ws_server.serve_forever, name="agent-ws", daemon=True
        )
        self._ws_thread.start()
        self.log(f"WebSocket telemetry on ws://{self.cfg.http_host}:{self.cfg.ws_port}")


# --------------------------------------------------------------------------
# entry point
# --------------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="HecTerra drone companion agent")
    ap.add_argument("--config", help="JSON config file")
    ap.add_argument("--backend", choices=("sim", "mavlink"))
    ap.add_argument("--device", help="MAVLink connection string")
    ap.add_argument("--job", help="JSON job file to fly")
    ap.add_argument("--demo", action="store_true", help="fly the built-in demo job")
    ap.add_argument("--time-multiplier", type=float, help="simulator speed-up")
    ap.add_argument("--http-port", type=int)
    ap.add_argument("--no-video", action="store_true")
    ap.add_argument("--serve", action="store_true", help="stay up after the job")
    args = ap.parse_args(argv)

    cfg = AgentConfig.load(args.config)
    if args.backend:
        cfg.backend = args.backend
    if args.device:
        cfg.device = args.device
    if args.time_multiplier:
        cfg.time_multiplier = args.time_multiplier
    if args.http_port:
        cfg.http_port = args.http_port
    if args.no_video:
        cfg.video_enabled = False
    if args.job:
        cfg.job_file = args.job
    if args.demo and cfg.time_multiplier <= 1.0:
        cfg.time_multiplier = 120.0

    agent = DroneAgent(cfg)
    agent.start()
    try:
        if args.demo:
            from drone.sortie import demo_plan

            agent.tank.fill_to(cfg.tank_capacity_ml)
            plan = demo_plan(cfg.home_lat, cfg.home_lon, rows=20, row_len=200.0)
            source = FileJobSource("", agent.tank)
            result = agent.run_job(plan, source.hooks(plan, agent))
            print(json.dumps(result.to_dict(), indent=2))
        elif cfg.job_file:
            source = FileJobSource(cfg.job_file, agent.tank)
            agent.tank.fill_to(cfg.tank_capacity_ml)
            if args.serve:
                agent.serve_jobs(source)
            else:
                plan = source.next_job()
                if plan is None:
                    print(f"no job in {cfg.job_file}")
                    return 1
                result = agent.run_job(plan, source.hooks(plan, agent))
                source.report(plan, result)
                print(json.dumps(result.to_dict(), indent=2))
        if args.serve or (not args.demo and not cfg.job_file):
            print(f"agent serving; HTTP :{cfg.http_port}  WS :{cfg.ws_port}  "
                  f"video :{cfg.video_port}.  Ctrl-C to stop.")
            while True:
                time.sleep(1.0)
    except KeyboardInterrupt:
        print("\nstopping")
    finally:
        agent.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
