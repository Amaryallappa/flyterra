"""HecTerra spray-drone companion-computer agent.

Modules (import them directly; this package deliberately imports nothing at
package level, so ``import drone`` never pulls in pymavlink or Pillow):

* :mod:`drone.backend`         -- ``FlightBackend`` interface, ``MissionItem``,
  ``DroneState``, ``.waypoints`` parsing, local geodesy helpers.
* :mod:`drone.sim_backend`     -- ``SimBackend``, the kinematic flight model
  everything is tested against here (SPEC section 6).
* :mod:`drone.mavlink_backend` -- ``MavlinkBackend``, real pymavlink/ArduCopter.
  Written and reviewed here but never executed: the sandbox blocks SITL.
* :mod:`drone.tank`            -- the 30 L spray tank and its level sensor.
* :mod:`drone.sortie`          -- one job's flight logic: transit, spray,
  refill-and-resume, flush (SPEC section 3).
* :mod:`drone.video`           -- simulated live downlink, MJPEG over HTTP.
* :mod:`drone.agent`           -- the process: config, backend selection, job
  loop, operator HTTP + WebSocket interface.
"""

__all__ = [
    "backend",
    "sim_backend",
    "mavlink_backend",
    "tank",
    "sortie",
    "video",
    "agent",
]

__version__ = "0.1.0"
