"""Cloud bridge: the Supabase side of the drone and base-station agents."""

from .client import SupabaseClient, SupabaseError
from .jobboard import SupabaseJobBoard

__all__ = ["SupabaseClient", "SupabaseError", "SupabaseJobBoard"]
