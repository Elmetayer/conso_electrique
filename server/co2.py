"""Intensité carbone de l'électricité en France, lue dans les données éCO2mix de RTE.

Source : jeu « eco2mix-national-tr » de l'ODRE (Opendatasoft), champ taux_co2, en g CO2eq/kWh,
au pas de 15 minutes, publié avec environ 20 à 30 minutes de retard. RTE ne publie pas de
prévision : les quarts d'heure à venir ont taux_co2 vide (lignes de prévision de consommation),
on les ignore. Quota ODRE : 50 000 appels par mois et par utilisateur, d'où le cache du relais.

Pas de clé API. Bibliothèque standard uniquement.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from marche import MarketError, paris_to_utc, utc_to_paris

ODRE_URL = "https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets/eco2mix-national-tr/records"
USER_AGENT = "OptiWatt-relay (+https://github.com/Elmetayer/conso_electrique)"


def _parse_time(value: str) -> datetime:
    """'2026-12-27T10:15:00+00:00' -> datetime UTC."""
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def parse(payload: bytes) -> list[tuple[datetime, int]]:
    """Réponse ODRE -> [(début UTC, g CO2eq/kWh), …] triés, sans les valeurs vides."""
    data = json.loads(payload)
    out = []
    for r in data.get("results", []):
        if r.get("taux_co2") is None or not r.get("date_heure"):
            continue
        out.append((_parse_time(r["date_heure"]), int(round(float(r["taux_co2"])))))
    return sorted(out)


def _get(since_utc: datetime) -> bytes:
    query = urllib.parse.urlencode({
        "select": "date_heure,taux_co2",
        "where": f"taux_co2 is not null and date_heure >= '{since_utc.strftime('%Y-%m-%dT%H:%M:%S')}+00:00'",
        "order_by": "date_heure",
        "limit": 100,
    })
    req = urllib.request.Request(f"{ODRE_URL}?{query}", headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.read()
    except urllib.error.HTTPError as e:
        if e.code == 429:
            raise MarketError(503, "ODRE limite le nombre de requêtes, réessayez plus tard") from e
        raise MarketError(502, f"ODRE : erreur HTTP {e.code}") from e
    except OSError as e:
        raise MarketError(502, f"ODRE injoignable ({e})") from e


def paris_midnight_utc(now_utc: datetime) -> datetime:
    local = utc_to_paris(now_utc)
    return paris_to_utc(local.replace(hour=0, minute=0, second=0, microsecond=0))


def fetch_today(now_utc: datetime | None = None) -> list[tuple[datetime, int]]:
    """Quarts d'heure publiés depuis minuit (heure de Paris), au plus 96 valeurs."""
    now_utc = now_utc or datetime.now(timezone.utc)
    return parse(_get(paris_midnight_utc(now_utc)))


def summary(points: list[tuple[datetime, int]], now_utc: datetime) -> dict | None:
    """Dernière valeur et moyennes horaires du jour (heure de Paris), None pour les heures sans donnée."""
    if not points:
        return None
    day = utc_to_paris(now_utc).date()
    sums, counts = [0] * 24, [0] * 24
    for t, g in points:
        local = utc_to_paris(t)
        if local.date() == day:
            sums[local.hour] += g
            counts[local.hour] += 1
    hours = [round(sums[h] / counts[h]) if counts[h] else None for h in range(24)]
    last_t, last_g = points[-1]
    age = int((now_utc - last_t).total_seconds() // 60) - 15  # fin du quart d'heure
    return {
        "heure": utc_to_paris(last_t).strftime("%Y-%m-%dT%H:%M"),
        "g": last_g,
        "age_min": max(0, age),
        "heures": hours,
        "unite": "gCO2eq/kWh",
    }
