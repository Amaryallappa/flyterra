"""Chemical registry for the HecTerra base station.

Each of the 8 cartridges on the station holds one agricultural chemical. To run the
two-factor dose verification (stepper flow count vs. load-cell weight drop) the
station must know the **density** of whatever is in each cartridge, because the
weight-based volume estimate is

    volume_ml = weight_drop_g / density_g_per_ml          (density kg/L == g/mL)

So the chemical table is not cosmetic metadata -- it is part of the safety check.
A wrong density silently biases the weight estimate and would either mask a blocked
tube or raise false alarms.

The table lives in the database (`chemicals` table, admin-editable from the admin web
app). This module keeps a default/bootstrap table as a plain dict so that:
  * the station can run offline from the built-in defaults, and
  * the DB layer can hand the exact same shape in via `ChemicalRegistry.from_rows()`.

#########################################################################
# DENSITY VALUES ARE INDICATIVE FORMULATION DENSITIES ONLY.
#
# They are typical bulk/solution densities for the named formulation class and
# are good enough for simulation and for commissioning, but EVERY value below
# MUST be confirmed against the specific supplier's Technical Data Sheet (TDS) /
# MSDS and re-measured on the station's own load cells before the machine is
# allowed to dispense for a paying customer. Different manufacturers of the same
# a.i. and % formulation ship measurably different specific gravities, and WP/WDG/SP
# powders are entered here as the density of the ready-to-use slurry/solution they
# are pre-mixed into, not the dry powder bulk density.
#
# Procedure: dispense 500 mL of the product into a tared vessel on a calibrated
# scale, density = grams / millilitres, average 3 runs, store via the admin app.
#########################################################################
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, Iterable, Iterator, List, Mapping, Optional

__all__ = [
    "Chemical",
    "ChemicalRegistry",
    "DEFAULT_CHEMICALS",
    "UnknownChemical",
]


class UnknownChemical(KeyError):
    """Raised when a cartridge/recipe references a chemical not in the registry."""


@dataclass(frozen=True)
class Chemical:
    """One row of the `chemicals` table."""

    name: str
    density_kg_per_l: float          # == g/mL. Used by the weight-based dose check.
    dose_ml_per_acre: float          # label dose, per acre, of formulated product
    chem_type: str                   # Herbicide / Insecticide / Fungicide / ...
    price_per_litre_inr: float = 0.0
    formulation: str = ""            # SL / EC / WP / WDG / SG / SP / liquid
    reentry_hours: int = 24          # advisory only, surfaced to the farmer app
    density_verified: bool = False   # True only once measured against supplier TDS
    notes: str = ""

    def __post_init__(self) -> None:
        if self.density_kg_per_l <= 0:
            raise ValueError(f"{self.name}: density must be > 0")
        if self.dose_ml_per_acre < 0:
            raise ValueError(f"{self.name}: dose must be >= 0")

    # density in g/mL is numerically identical to kg/L; named explicitly because
    # the dispenser works in grams and millilitres.
    @property
    def density_g_per_ml(self) -> float:
        return self.density_kg_per_l

    def grams_for_ml(self, millilitres: float) -> float:
        """Expected weight drop for a given dispensed volume."""
        return millilitres * self.density_g_per_ml

    def ml_for_grams(self, grams: float) -> float:
        """Volume implied by a measured weight drop -- estimate #2 of the dose check."""
        return grams / self.density_g_per_ml

    def ml_for_area(self, acres: float) -> float:
        return self.dose_ml_per_acre * acres

    def cost_for_ml(self, millilitres: float) -> float:
        return (millilitres / 1000.0) * self.price_per_litre_inr

    def to_row(self) -> Dict[str, Any]:
        """Shape accepted by the `chemicals` table / admin web app."""
        return asdict(self)

    @classmethod
    def from_row(cls, row: Mapping[str, Any]) -> "Chemical":
        """Build from a DB row / JSON object, ignoring unknown columns (id, timestamps)."""
        allowed = {f for f in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        kwargs = {k: v for k, v in row.items() if k in allowed}
        # tolerate the DB spelling variants
        if "density_kg_per_l" not in kwargs:
            for alt in ("density", "density_kg_l", "specific_gravity"):
                if alt in row:
                    kwargs["density_kg_per_l"] = float(row[alt])
                    break
        if "name" not in kwargs:
            raise ValueError("chemical row has no name")
        return cls(**kwargs)


# --------------------------------------------------------------------------- #
# Default bootstrap table: common Indian agricultural products.
# Doses are typical label rates per acre of FORMULATED PRODUCT (not a.i.).
# Prices are indicative Indian retail (INR / litre or / kg equivalent), 2024-25.
# See the warning block at the top of this file about densities.
# --------------------------------------------------------------------------- #
DEFAULT_CHEMICALS: List[Dict[str, Any]] = [
    dict(name="Glyphosate 41% SL", density_kg_per_l=1.17, dose_ml_per_acre=1000.0,
         chem_type="Herbicide", price_per_litre_inr=420.0, formulation="SL",
         reentry_hours=24, notes="Non-selective, post-emergent. Do not spray onto crop."),
    dict(name="2,4-D Amine Salt 58% SL", density_kg_per_l=1.21, dose_ml_per_acre=500.0,
         chem_type="Herbicide", price_per_litre_inr=360.0, formulation="SL",
         reentry_hours=24, notes="Broadleaf. High drift risk -- keep spray altitude low."),
    dict(name="Pendimethalin 30% EC", density_kg_per_l=1.03, dose_ml_per_acre=1300.0,
         chem_type="Herbicide", price_per_litre_inr=480.0, formulation="EC",
         reentry_hours=12, notes="Pre-emergent. Stains -- flush lines well after use."),
    dict(name="Imidacloprid 17.8% SL", density_kg_per_l=1.07, dose_ml_per_acre=60.0,
         chem_type="Insecticide", price_per_litre_inr=1250.0, formulation="SL",
         reentry_hours=12, notes="Systemic, sucking pests. Low dose -- verify small doses."),
    dict(name="Chlorpyrifos 20% EC", density_kg_per_l=1.05, dose_ml_per_acre=800.0,
         chem_type="Insecticide", price_per_litre_inr=520.0, formulation="EC",
         reentry_hours=48, notes="Restricted in some states -- check before scheduling."),
    dict(name="Cypermethrin 10% EC", density_kg_per_l=0.98, dose_ml_per_acre=400.0,
         chem_type="Insecticide", price_per_litre_inr=390.0, formulation="EC",
         reentry_hours=24),
    dict(name="Lambda-cyhalothrin 5% EC", density_kg_per_l=0.99, dose_ml_per_acre=200.0,
         chem_type="Insecticide", price_per_litre_inr=980.0, formulation="EC",
         reentry_hours=24),
    dict(name="Acetamiprid 20% SP", density_kg_per_l=1.10, dose_ml_per_acre=40.0,
         chem_type="Insecticide", price_per_litre_inr=2100.0, formulation="SP",
         reentry_hours=12, notes="Soluble powder pre-dissolved in cartridge."),
    dict(name="Emamectin Benzoate 5% SG", density_kg_per_l=1.12, dose_ml_per_acre=80.0,
         chem_type="Insecticide", price_per_litre_inr=3200.0, formulation="SG",
         reentry_hours=12, notes="Granule pre-dissolved. Keep agitation on."),
    dict(name="Mancozeb 75% WP", density_kg_per_l=1.35, dose_ml_per_acre=600.0,
         chem_type="Fungicide", price_per_litre_inr=340.0, formulation="WP",
         reentry_hours=24, notes="Wettable powder slurry -- settles, agitate cartridge."),
    dict(name="Propiconazole 25% EC", density_kg_per_l=1.04, dose_ml_per_acre=200.0,
         chem_type="Fungicide", price_per_litre_inr=1450.0, formulation="EC",
         reentry_hours=24),
    dict(name="Sulphur 80% WDG", density_kg_per_l=1.45, dose_ml_per_acre=1000.0,
         chem_type="Fungicide", price_per_litre_inr=210.0, formulation="WDG",
         reentry_hours=24, notes="Dense slurry -- highest density in the table."),
    dict(name="NPK 19:19:19 Soluble", density_kg_per_l=1.25, dose_ml_per_acre=1000.0,
         chem_type="Fertilizer", price_per_litre_inr=180.0, formulation="solution",
         reentry_hours=4, notes="Foliar feed, dissolved 1:4 in cartridge."),
    dict(name="Humic Acid 12% Liquid", density_kg_per_l=1.08, dose_ml_per_acre=500.0,
         chem_type="Biostimulant", price_per_litre_inr=260.0, formulation="liquid",
         reentry_hours=4),
    # The carrier itself, so that a water-only job can go through the same code path.
    dict(name="Water", density_kg_per_l=1.00, dose_ml_per_acre=0.0,
         chem_type="Carrier", price_per_litre_inr=0.0, formulation="liquid",
         reentry_hours=0, density_verified=True, notes="Clean water, 1053 L station tank."),
]


class ChemicalRegistry:
    """Lookup table of chemicals, keyed by name (case-insensitive).

    Backed by the DB `chemicals` table in production; falls back to
    DEFAULT_CHEMICALS so the station can boot with no network.
    """

    def __init__(self, chemicals: Optional[Iterable[Chemical]] = None) -> None:
        self._by_key: Dict[str, Chemical] = {}
        for chem in chemicals or ():
            self.upsert(chem)

    # -- construction ------------------------------------------------------- #
    @classmethod
    def defaults(cls) -> "ChemicalRegistry":
        return cls.from_rows(DEFAULT_CHEMICALS)

    @classmethod
    def from_rows(cls, rows: Iterable[Mapping[str, Any]]) -> "ChemicalRegistry":
        """Build from DB rows / JSON list -- what the DB layer will call."""
        return cls(Chemical.from_row(r) for r in rows)

    @classmethod
    def from_json(cls, text: str) -> "ChemicalRegistry":
        return cls.from_rows(json.loads(text))

    # -- access ------------------------------------------------------------- #
    @staticmethod
    def _key(name: str) -> str:
        return " ".join(str(name).strip().lower().split())

    def get(self, name: str) -> Chemical:
        try:
            return self._by_key[self._key(name)]
        except KeyError:
            raise UnknownChemical(
                f"chemical {name!r} is not in the registry; known: {sorted(self.names())}"
            ) from None

    def has(self, name: str) -> bool:
        return self._key(name) in self._by_key

    def names(self) -> List[str]:
        return [c.name for c in self._by_key.values()]

    def all(self) -> List[Chemical]:
        return list(self._by_key.values())

    def by_type(self, chem_type: str) -> List[Chemical]:
        t = chem_type.strip().lower()
        return [c for c in self._by_key.values() if c.chem_type.lower() == t]

    def __len__(self) -> int:
        return len(self._by_key)

    def __iter__(self) -> Iterator[Chemical]:
        return iter(self._by_key.values())

    def __contains__(self, name: object) -> bool:
        return isinstance(name, str) and self.has(name)

    # -- mutation (admin web app writes these through the DB) ---------------- #
    def upsert(self, chem: Chemical) -> Chemical:
        self._by_key[self._key(chem.name)] = chem
        return chem

    def update_density(self, name: str, density_kg_per_l: float,
                       verified: bool = True) -> Chemical:
        """Admin action after measuring the product against its TDS."""
        current = self.get(name)
        updated = Chemical(**{**current.to_row(),
                              "density_kg_per_l": float(density_kg_per_l),
                              "density_verified": bool(verified)})
        return self.upsert(updated)

    def remove(self, name: str) -> None:
        self._by_key.pop(self._key(name), None)

    # -- serialisation ------------------------------------------------------ #
    def to_rows(self) -> List[Dict[str, Any]]:
        return [c.to_row() for c in self._by_key.values()]

    def to_json(self, indent: int = 2) -> str:
        return json.dumps(self.to_rows(), indent=indent)

    def unverified(self) -> List[Chemical]:
        """Chemicals whose density has not been confirmed against a supplier TDS."""
        return [c for c in self._by_key.values() if not c.density_verified]


if __name__ == "__main__":  # pragma: no cover - manual inspection
    reg = ChemicalRegistry.defaults()
    print(f"{len(reg)} chemicals in default table\n")
    print(f"{'name':<28}{'type':<14}{'kg/L':>7}{'ml/acre':>10}{'INR/L':>9}")
    print("-" * 68)
    for c in sorted(reg, key=lambda x: (x.chem_type, x.name)):
        print(f"{c.name:<28}{c.chem_type:<14}{c.density_kg_per_l:>7.2f}"
              f"{c.dose_ml_per_acre:>10.0f}{c.price_per_litre_inr:>9.0f}")
    print(f"\ndensities pending TDS confirmation: {len(reg.unverified())}")
    g = reg.get("Glyphosate 41% SL")
    print(f"\n500 mL {g.name} should weigh {g.grams_for_ml(500):.1f} g")
    print(f"a 585.0 g drop implies {g.ml_for_grams(585.0):.1f} mL")
