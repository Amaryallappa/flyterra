"""Shared geometry and mission-file library for the HecTerra spray-drone system.

Imported by the drone agent, the station agent and the operator web app
backend.  Nothing here touches the network or hardware at import time.

Quick tour
----------
``common.geo``        WGS84 distance / bearing / local tangent plane / polygon area
``common.coverage``   boustrophedon spray path planning + tank-capacity splitting
``common.transit``    base <-> field routes with climb and descent
``common.waypoints``  Mission Planner ``.waypoints`` read/write + mission builders

See ``SPEC.md`` sections 3 and 5.
"""

from __future__ import annotations

__version__ = "1.0.0"

__all__ = ["geo", "coverage", "transit", "waypoints"]
