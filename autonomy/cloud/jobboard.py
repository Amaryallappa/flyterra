"""Supabase-backed JobBoard: the real database behind the base-station controller.

The station and the drone never call each other. They hand off through flags on
the `operations` row, each waiting for the other. This class is the station's
half of that; `cloud.drone_link.DroneLink` is the drone's.

Handoff is by sequence number, not boolean: the station stamps each load with
`load_seq`, and only counts the drone as home once `returned_seq == load_seq`.
A stale flag from the previous load therefore cannot satisfy the current wait.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from station.controller import JobBoard

from .client import SupabaseClient, SupabaseError

log = logging.getLogger(__name__)

# Station flags -> operations columns. Anything not named here is ignored
# rather than blindly written, so a typo in the controller cannot create a
# silent no-op column or a 400 that stalls the job.
_STATION_FIELDS = {
    "station_ready": "station_ready",
    "load_seq": "load_seq",
    "load_area_acres": "load_area_acres",
    "cleaning_water_ready": "cleaning_water_ready",
    "station_state": "station_phase",
    "station_phase": "station_phase",
    "station_fault": "station_fault",
    "refill_cycle": "refill_cycle",
    "tank_level_l": "tank_level_l",
    "drone_docked": "drone_docked",
    "mix_summary": "mix_summary",
}

_DRONE_FIELDS = (
    "returned_seq", "remaining_acres", "sprayed_acres", "resume_waypoint_index",
    "total_waypoints", "cleaning_complete", "drone_fault", "drone_requests_refill",
    "drone_docked", "sorties_flown", "tank_level_l", "current_phase",
)


class SupabaseJobBoard(JobBoard):
    """Production JobBoard. Fails loud: a write that is rejected raises."""

    def __init__(self, client: SupabaseClient, station_id: int,
                 lookahead_mins: int = 30) -> None:
        self.db = client
        self.station_id = int(station_id)
        self.lookahead_mins = lookahead_mins
        self._tank_cache: Dict[str, Dict[str, Any]] = {}

    # ------------------------------------------------------------- claim ---

    def claim_next_booking(self, station_id: str) -> Optional[Dict[str, Any]]:
        """Take the next due booking, locking it so no other station can.

        `claim_next_job` is SECURITY DEFINER and uses FOR UPDATE SKIP LOCKED.
        """
        try:
            res = self.db.rpc("claim_next_job", {
                "p_station_id": self.station_id,
                "p_lookahead_mins": self.lookahead_mins,
            })
        except SupabaseError as exc:
            log.error("could not claim a booking: %s", exc)
            return None

        if not res or not res.get("claimed"):
            return None

        log.info("claimed booking %s (operation %s): %s, %.2f acres",
                 res.get("booking_id"), res.get("operation_id"),
                 res.get("field_name"), float(res.get("area_acres") or 0))

        chemicals: List[Dict[str, Any]] = []
        for c in res.get("chemicals") or []:
            chemicals.append({
                "name": c.get("chemical_name"),
                "ml_per_acre": float(c.get("ml_per_acre") or 0),
                "density_kg_per_l": float(c.get("density") or 1.0),
                "chemical_id": c.get("chemical_id"),
                "tank_index": c.get("tank_index"),
            })

        return {
            "id": res.get("operation_id"),
            "operation_id": res.get("operation_id"),
            "booking_id": res.get("booking_id"),
            "field_id": res.get("field_id"),
            "field_name": res.get("field_name"),
            "area_acres": float(res.get("area_acres") or 0),
            "boundary": res.get("boundary"),
            "drone_id": res.get("drone_id"),
            "scheduled_at": res.get("scheduled_start"),
            "chemicals": chemicals,
        }

    # ----------------------------------------------------------- publish ---

    def publish(self, job_id: Optional[str], fields: Dict[str, Any]) -> None:
        if job_id is None:
            return
        patch: Dict[str, Any] = {}
        for key, value in fields.items():
            col = _STATION_FIELDS.get(key)
            if col is None:
                log.debug("ignoring unmapped station field %r", key)
                continue
            patch[col] = value
        if not patch:
            return
        if patch.get("station_ready"):
            patch.setdefault("station_ready_at", "now()")
        try:
            self.db.update("operations", {"operation_id": f"eq.{job_id}"}, patch)
        except SupabaseError as exc:
            log.error("publish failed for operation %s: %s", job_id, exc)
            raise

    def read_drone(self, job_id: Optional[str]) -> Dict[str, Any]:
        if job_id is None:
            return {}
        try:
            rows = self.db.select(
                "operations", {"operation_id": f"eq.{job_id}"},
                select=",".join(_DRONE_FIELDS))
        except SupabaseError as exc:
            log.warning("could not read drone flags for %s: %s", job_id, exc)
            return {}
        if not rows:
            return {}
        row = rows[0]
        # numeric columns arrive as strings over PostgREST
        for k in ("remaining_acres", "sprayed_acres", "tank_level_l"):
            if row.get(k) is not None:
                row[k] = float(row[k])
        return row

    # -------------------------------------------------------------- logs ---

    def log_dispense(self, row: Dict[str, Any]) -> None:
        """Append one dose to the audit trail and decrement the tank."""
        payload = {
            "operation_id": row.get("operation_id") or row.get("job_id"),
            "booking_id": row.get("booking_id"),
            "station_id": self.station_id,
            "kind": row.get("kind", "Chemical"),
            "refill_cycle": int(row.get("refill_cycle") or 0),
            "requested_ml": row.get("requested_ml"),
            "steps_commanded": row.get("steps_commanded"),
            "steps_actual": row.get("steps_actual"),
            "pump_steps_per_ml": row.get("pump_steps_per_ml"),
            "volume_by_steps_ml": row.get("volume_by_steps_ml"),
            "weight_before_g": row.get("weight_before_g"),
            "weight_after_g": row.get("weight_after_g"),
            "density_kg_per_l": row.get("density_kg_per_l"),
            "volume_by_weight_ml": row.get("volume_by_weight_ml"),
            "deviation_ml": row.get("deviation_ml"),
            "deviation_percent": row.get("deviation_percent"),
            "tolerance_percent": row.get("tolerance_percent", 3.0),
            "hard_limit_percent": row.get("hard_limit_percent", 8.0),
            "verdict": _verdict(row.get("verdict")),
            "failure_reason": row.get("failure_reason") or row.get("reason"),
            "duration_ms": row.get("duration_ms"),
        }
        tank = self._tank_for(row.get("chemical_name"), row.get("tank_index"))
        if tank:
            payload["tank_id"] = tank["tank_id"]
            payload["chemical_id"] = tank.get("chemical_id")

        try:
            self.db.insert("dispense_logs", payload, returning=False)
        except SupabaseError as exc:
            # A dose that cannot be recorded must not pass silently: the audit
            # trail is the product. Surface it rather than spray unlogged.
            log.error("could not record dispense: %s", exc)
            raise

        delivered = row.get("volume_by_weight_ml") or row.get("volume_by_steps_ml")
        if tank and delivered:
            new_level = max(0.0, float(tank.get("current_volume_ml") or 0) - float(delivered))
            try:
                self.db.update("station_tanks", {"tank_id": f"eq.{tank['tank_id']}"},
                               {"current_volume_ml": round(new_level, 2),
                                "last_weight_g": row.get("weight_after_g")})
                tank["current_volume_ml"] = new_level
            except SupabaseError as exc:
                log.warning("tank level not updated: %s", exc)

    def log_health(self, row: Dict[str, Any]) -> None:
        payload = {
            "station_id": self.station_id,
            "booking_id": row.get("booking_id"),
            "water_tank_empty": bool(row.get("water_tank_empty", False)),
            "flow_rate_per_min": row.get("flow_rate_per_min"),
            "cartridge_levels_json": row.get("cartridges") or row.get("cartridge_levels_json"),
            "charging_slots_status": row.get("chargers") or row.get("charging_slots_status"),
        }
        try:
            self.db.insert("station_health_logs", payload, returning=False)
        except SupabaseError as exc:
            log.warning("health log not written: %s", exc)   # non-critical

        live = {
            "station_id": self.station_id,
            "online": True,
            "phase": row.get("state") or row.get("phase"),
            "water_level_l": row.get("water_level_l"),
            "tank_levels": row.get("cartridges"),
            "roof_open": bool(row.get("roof_open", False)),
            "drone_docked": bool(row.get("drone_docked", False)),
            "charger_status": row.get("chargers"),
            "last_error": row.get("fault"),
            "last_heartbeat": "now()",
        }
        try:
            self.db.upsert("station_state", {k: v for k, v in live.items() if v is not None},
                           on_conflict="station_id")
        except SupabaseError as exc:
            log.warning("station_state not updated: %s", exc)

    # ------------------------------------------------------------- close ---

    def close_job(self, job_id: str, status: str, summary: Dict[str, Any]) -> None:
        done = str(status).lower() in ("complete", "completed", "done")
        try:
            rows = self.db.update(
                "operations", {"operation_id": f"eq.{job_id}"},
                {"status": "Completed" if done else "Failed",
                 "current_phase": "Complete" if done else "Idle",
                 "completed_at": "now()",
                 "spray_progress_percent": 100.0 if done else None,
                 "mix_summary": summary,
                 "notes": summary.get("notes") if isinstance(summary, dict) else None})
        except SupabaseError as exc:
            log.error("could not close operation %s: %s", job_id, exc)
            raise

        booking_id = rows[0].get("booking_id") if rows else None
        if booking_id:
            try:
                self.db.update("bookings", {"booking_id": f"eq.{booking_id}"},
                               {"service_status": "Completed" if done else "On_Hold",
                                "actual_end": "now()"})
            except SupabaseError as exc:
                log.warning("booking %s not closed: %s", booking_id, exc)
        log.info("operation %s closed as %s", job_id, status)

    # ------------------------------------------------------------ tanks ----

    def _tank_for(self, chemical_name: Optional[str],
                  tank_index: Optional[int]) -> Optional[Dict[str, Any]]:
        if not self._tank_cache:
            try:
                for t in self.db.select(
                        "station_tanks", {"station_id": f"eq.{self.station_id}"},
                        select="tank_id,tank_index,chemical_id,current_volume_ml,"
                               "chemicals(chemical_name)"):
                    name = (t.get("chemicals") or {}).get("chemical_name")
                    t["current_volume_ml"] = float(t.get("current_volume_ml") or 0)
                    if name:
                        self._tank_cache[name] = t
                    self._tank_cache[f"#{t['tank_index']}"] = t
            except SupabaseError as exc:
                log.warning("tank map unavailable: %s", exc)
                return None
        if chemical_name and chemical_name in self._tank_cache:
            return self._tank_cache[chemical_name]
        if tank_index is not None:
            return self._tank_cache.get(f"#{tank_index}")
        return None


def _verdict(v: Any) -> str:
    """Map the controller's verdict words onto the dispense_verdict enum."""
    s = str(v or "").strip().lower()
    if s in ("verified", "ok", "pass", "passed"):
        return "Verified"
    if s in ("failed", "fail", "cartridge_empty", "blocked"):
        return "Failed"
    if s in ("aborted", "abort", "cancelled"):
        return "Aborted"
    return "Deviation_Warning"
