"""Minimal Supabase REST + Auth client for the device agents.

Why not `supabase-py`: the agents need exactly four verbs (select, insert,
update, rpc) plus password sign-in and token refresh. httpx is already a
dependency and this keeps the field-deployed software small and auditable.

The device signs in as an ordinary account with role Operator. It never holds
the service-role key, so row-level security still applies to everything it
writes and a stolen device can be revoked on its own.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from typing import Any, Dict, List, Optional

import httpx

log = logging.getLogger(__name__)

DEFAULT_URL = "https://dxuxbmrkoflzbmpegkye.supabase.co"
# Publishable key: safe to ship, confers nothing on its own; RLS decides access.
DEFAULT_ANON = (
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."
    "eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImR4dXhibXJrb2ZsemJtcGVna3llIiwicm9sZSI6"
    "ImFub24iLCJpYXQiOjE3NzEyNjE1MTksImV4cCI6MjA4NjgzNzUxOX0."
    "yjTaJYt6awI_vDjcCd_Fee79qVK2zzxHyleXYdK_9Ic"
)


class SupabaseError(RuntimeError):
    """A request was rejected. Carries the status and the server's message."""

    def __init__(self, status: int, message: str, body: Any = None):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.message = message
        self.body = body


class SupabaseClient:
    """Thread-safe Supabase client with automatic token refresh."""

    def __init__(
        self,
        url: str | None = None,
        anon_key: str | None = None,
        *,
        timeout: float = 20.0,
        retries: int = 3,
    ) -> None:
        self.url = (url or os.environ.get("SUPABASE_URL") or DEFAULT_URL).rstrip("/")
        self.anon_key = anon_key or os.environ.get("SUPABASE_ANON_KEY") or DEFAULT_ANON
        self.retries = retries
        self._http = httpx.Client(timeout=timeout)
        self._lock = threading.Lock()
        self._access: Optional[str] = None
        self._refresh: Optional[str] = None
        self._expires_at: float = 0.0
        self.account: Optional[Dict[str, Any]] = None

    # ------------------------------------------------------------- auth ---

    def sign_in(self, email: str, password: str) -> Dict[str, Any]:
        """Sign in as a device account. Returns the public.accounts row."""
        body = self._raw(
            "POST", f"{self.url}/auth/v1/token?grant_type=password",
            json={"email": email, "password": password}, auth=False,
        )
        self._store_session(body)
        rows = self.select("accounts", {"account_id": f"eq.{body['user']['id']}"})
        if not rows:
            raise SupabaseError(403, "signed in but no accounts row exists for this user")
        self.account = rows[0]
        if self.account.get("role") not in ("Operator", "Admin"):
            raise SupabaseError(
                403,
                f"device account has role {self.account.get('role')!r}; "
                "it needs Operator or Admin to write telemetry",
            )
        if self.account.get("is_active") is False:
            raise SupabaseError(403, "this device account has been deactivated")
        log.info("signed in as %s (%s)", self.account.get("username"), self.account.get("role"))
        return self.account

    def _store_session(self, body: Dict[str, Any]) -> None:
        with self._lock:
            self._access = body.get("access_token")
            self._refresh = body.get("refresh_token")
            # refresh a minute early so a long poll never runs out mid-request
            self._expires_at = time.time() + float(body.get("expires_in", 3600)) - 60

    def _ensure_token(self) -> None:
        with self._lock:
            needs = self._refresh and self._access and time.time() >= self._expires_at
            token = self._refresh
        if not needs:
            return
        try:
            body = self._raw(
                "POST", f"{self.url}/auth/v1/token?grant_type=refresh_token",
                json={"refresh_token": token}, auth=False,
            )
            self._store_session(body)
            log.debug("refreshed access token")
        except SupabaseError as exc:
            log.warning("token refresh failed (%s); continuing with the old token", exc)

    @property
    def account_id(self) -> Optional[str]:
        return (self.account or {}).get("account_id")

    # ---------------------------------------------------------- requests ---

    def _headers(self, auth: bool = True, extra: Dict[str, str] | None = None) -> Dict[str, str]:
        h = {"apikey": self.anon_key, "Content-Type": "application/json"}
        with self._lock:
            token = self._access
        h["Authorization"] = f"Bearer {token or self.anon_key}" if auth else f"Bearer {self.anon_key}"
        if extra:
            h.update(extra)
        return h

    def _raw(self, method: str, url: str, *, auth: bool = True, **kw) -> Any:
        """One request, with retries on transport errors and 5xx."""
        headers = self._headers(auth, kw.pop("headers", None))
        last: Exception | None = None
        for attempt in range(self.retries):
            try:
                r = self._http.request(method, url, headers=headers, **kw)
            except httpx.HTTPError as exc:         # DNS, TLS, timeout, reset
                last = exc
                if attempt + 1 < self.retries:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                raise SupabaseError(0, f"network error talking to Supabase: {exc}") from exc

            if r.status_code >= 500 and attempt + 1 < self.retries:
                time.sleep(1.5 * (attempt + 1))
                continue

            if r.status_code >= 400:
                try:
                    body = r.json()
                except Exception:
                    body = r.text
                msg = "unknown error"
                if isinstance(body, dict):
                    msg = (body.get("message") or body.get("error_description")
                           or body.get("msg") or body.get("hint") or str(body))
                elif body:
                    msg = str(body)[:400]
                raise SupabaseError(r.status_code, msg, body)

            if not r.content:
                return None
            try:
                return r.json()
            except ValueError:
                return r.text
        raise SupabaseError(0, f"gave up after {self.retries} attempts: {last}")

    def _rest(self, method: str, table: str, **kw) -> Any:
        self._ensure_token()
        return self._raw(method, f"{self.url}/rest/v1/{table}", **kw)

    # ------------------------------------------------------------- verbs ---

    def select(self, table: str, filters: Dict[str, str] | None = None,
               select: str = "*", order: str | None = None,
               limit: int | None = None) -> List[Dict[str, Any]]:
        params: Dict[str, str] = {"select": select}
        params.update(filters or {})
        if order:
            params["order"] = order
        if limit:
            params["limit"] = str(limit)
        return self._rest("GET", table, params=params) or []

    def insert(self, table: str, rows: Dict[str, Any] | List[Dict[str, Any]],
               *, returning: bool = True) -> List[Dict[str, Any]]:
        payload = rows if isinstance(rows, list) else [rows]
        prefer = "return=representation" if returning else "return=minimal"
        return self._rest("POST", table, json=payload,
                          headers={"Prefer": prefer}) or []

    def upsert(self, table: str, rows: Dict[str, Any] | List[Dict[str, Any]],
               on_conflict: str) -> List[Dict[str, Any]]:
        payload = rows if isinstance(rows, list) else [rows]
        return self._rest("POST", table, json=payload,
                          params={"on_conflict": on_conflict},
                          headers={"Prefer": "return=representation,resolution=merge-duplicates"}) or []

    def update(self, table: str, filters: Dict[str, str],
               patch: Dict[str, Any]) -> List[Dict[str, Any]]:
        return self._rest("PATCH", table, params=filters, json=patch,
                          headers={"Prefer": "return=representation"}) or []

    def rpc(self, fn: str, args: Dict[str, Any] | None = None) -> Any:
        self._ensure_token()
        return self._raw("POST", f"{self.url}/rest/v1/rpc/{fn}", json=args or {})

    # ----------------------------------------------------------- storage ---

    def storage_upload(self, bucket: str, path: str, data: str,
                       content_type: str = "text/plain") -> None:
        self._ensure_token()
        self._raw("POST", f"{self.url}/storage/v1/object/{bucket}/{path}",
                  content=data.encode(),
                  headers={"Content-Type": content_type, "x-upsert": "true"})

    def storage_download(self, bucket: str, path: str) -> str:
        r = self._http.get(f"{self.url}/storage/v1/object/public/{bucket}/{path}")
        if r.status_code >= 400:
            raise SupabaseError(r.status_code, f"cannot read {bucket}/{path}")
        return r.text

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "SupabaseClient":
        return self

    def __exit__(self, *exc) -> None:
        self.close()
