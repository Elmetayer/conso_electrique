"""Déséquilibre du système électrique français, publié par RTE (API « Balancing Energy »).

Ressource imbalance_data : …/open_api/balancing_energy/v4/imbalance_data?start_date=…&end_date=…
Identifiants de l'application RTE dans RTE_BALANCING_ID / RTE_BALANCING_SECRET.

Le détail des champs renvoyés n'a pas encore été vérifié sur une vraie réponse : la lecture est
volontairement tolérante (premier champ numérique reconnu parmi IMBALANCE_FIELDS) et la route
/api/desequilibre/brut du relais renvoie la réponse brute d'une journée pour caler ce choix.
Convention retenue : MW, positif = système excédentaire, négatif = système déficitaire.
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone

from marche import MarketError, month_bounds, paris_offset, utc_to_paris
from rte import RteClient, RteError

PATH = "balancing_energy/v4/imbalance_data"
IMBALANCE_FIELDS = ("system_imbalance", "imbalance", "imbalance_volume", "value")
_client: RteClient | None = None


def configured() -> bool:
    return bool(os.environ.get("RTE_BALANCING_ID") and os.environ.get("RTE_BALANCING_SECRET"))


def client() -> RteClient:
    global _client
    if _client is None:
        _client = RteClient(os.environ.get("RTE_BALANCING_ID", ""), os.environ.get("RTE_BALANCING_SECRET", ""))
    return _client


def iso_paris(utc: datetime) -> str:
    """UTC -> 'AAAA-MM-JJTHH:MM:SS+01:00' (format attendu par les API RTE)."""
    off = paris_offset(utc)
    return (utc + off).strftime("%Y-%m-%dT%H:%M:%S") + f"+{int(off.total_seconds() // 3600):02d}:00"


def _parse_dt(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


def parse_imbalance(payload: dict) -> tuple[list[list], str]:
    """Réponse imbalance_data -> ([[heure murale de Paris 'AAAA-MM-JJTHH:MM' (début), MW], …], champ lu)."""
    series = payload.get("imbalance_data")
    if not isinstance(series, list):
        raise MarketError(502, f"RTE : réponse inattendue (clés : {', '.join(payload)[:200]})")
    out, field = {}, None
    for item in series:
        for v in item.get("values", []) if isinstance(item, dict) else []:
            if field is None:
                field = next((f for f in IMBALANCE_FIELDS if isinstance(v.get(f), (int, float))), None)
                if field is None:
                    raise MarketError(502, f"RTE : aucun champ de déséquilibre reconnu (champs : {', '.join(v)[:200]})")
            if v.get("start_date") and isinstance(v.get(field), (int, float)):
                t = utc_to_paris(_parse_dt(v["start_date"])).strftime("%Y-%m-%dT%H:%M")
                out[t] = round(float(v[field]), 1)
    return sorted([t, mw] for t, mw in out.items()), field or ""


def fetch_month(month: str) -> list[list]:
    t0, t1 = month_bounds(month)
    t1 = min(t1, datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0) + timedelta(hours=1))
    if t1 <= t0:
        return []
    try:
        payload = client().get(PATH, {"start_date": iso_paris(t0), "end_date": iso_paris(t1)})
    except RteError as e:
        raise MarketError(e.status, str(e)) from e
    return parse_imbalance(payload)[0]


def fetch_recent(hours: int = 6) -> list[list]:
    """Déséquilibre des dernières heures (pour l'écran AMOLED, qui n'affiche que la dernière valeur)."""
    t1 = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    try:
        payload = client().get(PATH, {"start_date": iso_paris(t1 - timedelta(hours=hours)), "end_date": iso_paris(t1)})
    except RteError as e:
        raise MarketError(e.status, str(e)) from e
    return parse_imbalance(payload)[0]


def fetch_raw(day: str) -> dict:
    """Réponse brute d'une journée (calage du format)."""
    d = datetime.fromisoformat(day)
    t0 = (d - timedelta(hours=1)).replace(tzinfo=timezone.utc)
    try:
        return client().get(PATH, {"start_date": iso_paris(t0), "end_date": iso_paris(t0 + timedelta(days=1))})
    except RteError as e:
        raise MarketError(e.status, str(e)) from e
