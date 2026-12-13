"""Déséquilibre du système électrique français, lu sur la plateforme de transparence ENTSO-E.

Deux données publiées par RTE sur ENTSO-E, zone de réglage France (10YFR-RTE------C) :

- « Total Imbalance Volumes » (article 17.1.H, documentType A86, businessType A19) : volume
  d'écart du système par quart d'heure, en MWh, avec un sens par série
  (flowDirection A01 = excédent, compté positif ; A02 = déficit, compté négatif, même
  convention qu'entsoe-py). On le convertit en puissance moyenne (MW) sur l'intervalle.
- « Imbalance Prices » (article 17.1.G, documentType A85) : prix de règlement des écarts
  (€/MWh). S'il y a deux prix (catégories A04 excédent / A05 déficit), on garde celui qui
  correspond au sens du déséquilibre.

Les réponses sont des archives ZIP contenant un ou plusieurs XML (ou un XML seul, ou un
« Acknowledgement » quand il n'y a pas de données). Le token est celui des prix day-ahead
(ENTSOE_TOKEN). La route /api/desequilibre/brut du relais renvoie le XML brut d'une journée
pour vérifier ces conventions sur une vraie réponse.

Bibliothèque standard uniquement.
"""

from __future__ import annotations

import io
import os
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timedelta, timezone

from marche import (MarketError, RESOLUTIONS, ZONE_FR, _get, _local, _parse_utc, _text, month_bounds,
                    paris_to_utc, utc_to_paris)

DIRECTION = {"A01": 1, "A02": -1, "A03": 1}
_RAW_LIMIT = 100_000  # caractères de XML renvoyés par /api/desequilibre/brut


def token() -> str:
    return os.environ.get("ENTSOE_TOKEN", "")


def configured() -> bool:
    return bool(token())


# ---------- Lecture des réponses ----------

def _documents(payload: bytes) -> list[bytes]:
    """Réponse ENTSO-E -> liste de documents XML (archive ZIP dépliée)."""
    if payload[:2] == b"PK":
        with zipfile.ZipFile(io.BytesIO(payload)) as z:
            return [z.read(n) for n in sorted(z.namelist()) if n.lower().endswith(".xml")]
    return [payload]


def _root(doc: bytes) -> ET.Element | None:
    """Racine du document, ou None si ENTSO-E répond « pas de données »."""
    root = ET.fromstring(doc)
    if _local(root.tag) == "Acknowledgement_MarketDocument":
        reason = " ".join(e.text or "" for e in root.iter() if _local(e.tag) == "text")
        if "No matching data" in reason:
            return None
        raise MarketError(502, f"ENTSO-E : {reason.strip() or 'réponse inattendue'}")
    return root


def _child(el: ET.Element, name: str) -> ET.Element | None:
    """Enfant direct par nom local, sans tenir compte de la casse (imbalance_Price / imbalance_price)."""
    name = name.lower()
    return next((c for c in el if _local(c.tag).lower() == name), None)


def _points(ts: ET.Element):
    """Points d'une série : (début UTC, durée en minutes, élément Point). Courbe A03 : point prolongé."""
    for period in (c for c in ts if _local(c.tag) == "Period"):
        start, end = _text(period, "timeInterval", "start"), _text(period, "timeInterval", "end")
        res = RESOLUTIONS.get(_text(period, "resolution") or "")
        if not (start and end and res):
            continue
        t0, t1 = _parse_utc(start), _parse_utc(end)
        by_pos = {}
        for pt in (c for c in period if _local(c.tag) == "Point"):
            pos = _text(pt, "position")
            if pos:
                by_pos[int(pos)] = pt
        last = None
        for pos in range(1, int((t1 - t0) / timedelta(minutes=res)) + 1):
            last = by_pos.get(pos, last)
            if last is not None:
                yield t0 + (pos - 1) * timedelta(minutes=res), res, last


def parse_volumes(payload: bytes) -> dict[datetime, float]:
    """A86 -> {début UTC: puissance moyenne en MW, + excédent / − déficit}."""
    out: dict[datetime, float] = {}
    for doc in _documents(payload):
        root = _root(doc)
        if root is None:
            continue
        for ts in (e for e in root.iter() if _local(e.tag) == "TimeSeries"):
            sign = DIRECTION.get(_text(ts, "flowDirection.direction") or "", 1)
            unit = (_text(ts, "quantity_Measure_Unit.name") or "MWH").upper()
            for t, res, pt in _points(ts):
                q = _child(pt, "quantity")
                if q is None or not (q.text or "").strip():
                    continue
                mw = float(q.text) * (60 / res if unit == "MWH" else 1)
                out[t] = out.get(t, 0.0) + sign * mw  # deux sens sur un même pas : solde
    return out


def parse_prices(payload: bytes) -> dict[datetime, dict[str, float]]:
    """A85 -> {début UTC: {catégorie ('A04', 'A05' ou '' si prix unique): €/MWh}}."""
    out: dict[datetime, dict[str, float]] = {}
    for doc in _documents(payload):
        root = _root(doc)
        if root is None:
            continue
        for ts in (e for e in root.iter() if _local(e.tag) == "TimeSeries"):
            for t, _, pt in _points(ts):
                amount = _child(pt, "imbalance_Price.amount")
                if amount is None or not (amount.text or "").strip():
                    continue
                cat = _child(pt, "imbalance_Price.category")
                out.setdefault(t, {})[(cat.text or "").strip() if cat is not None else ""] = float(amount.text)
    return out


def pick_price(prices: dict[str, float] | None, mw: float) -> float | None:
    """Prix unique s'il existe, sinon celui du sens du déséquilibre (A05 déficit, A04 excédent)."""
    if not prices:
        return None
    if "" in prices:
        return prices[""]
    wanted = "A05" if mw < 0 else "A04"
    return prices.get(wanted, next(iter(prices.values())))


def merge(volumes: dict[datetime, float], prices: dict[datetime, dict[str, float]],
          t0: datetime, t1: datetime) -> list[list]:
    """[[heure murale de Paris 'AAAA-MM-JJTHH:MM' (début), MW, prix d'écart €/MWh ou None], …]."""
    out = []
    for t in sorted(volumes):
        if t0 <= t < t1:
            mw = volumes[t]
            price = pick_price(prices.get(t), mw)
            out.append([utc_to_paris(t).strftime("%Y-%m-%dT%H:%M"), round(mw, 1),
                        None if price is None else round(price, 2)])
    return out


# ---------- Appels ----------

def _period(t0: datetime, t1: datetime) -> dict:
    return {"periodStart": t0.strftime("%Y%m%d%H%M"), "periodEnd": t1.strftime("%Y%m%d%H%M")}


def _fetch(t0: datetime, t1: datetime) -> list[list]:
    period = _period(t0, t1)
    volumes = parse_volumes(_get({"documentType": "A86", "businessType": "A19",
                                  "controlArea_Domain": ZONE_FR, **period}, token()))
    try:
        prices = parse_prices(_get({"documentType": "A85", "controlArea_Domain": ZONE_FR, **period}, token()))
    except MarketError:
        prices = {}  # le prix est un complément : le volume seul reste utile
    return merge(volumes, prices, t0, t1)


def _now_hour() -> datetime:
    return datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)


def fetch_month(month: str) -> list[list]:
    t0, t1 = month_bounds(month)
    t1 = min(t1, _now_hour())
    if t1 <= t0:
        return []
    return _fetch(t0, t1)


def fetch_recent(hours: int = 24) -> list[list]:
    """Déséquilibre des dernières heures (pour l'écran AMOLED, qui n'affiche que la dernière valeur)."""
    t1 = _now_hour()
    return _fetch(t1 - timedelta(hours=hours), t1)


def fetch_raw(day: str) -> dict:
    """XML brut d'une journée (volumes et prix), pour vérifier les conventions."""
    t0 = paris_to_utc(datetime.fromisoformat(day))
    period = _period(t0, t0 + timedelta(days=1))
    out = {"jour": day}
    for key, params in (("volumes", {"documentType": "A86", "businessType": "A19"}),
                        ("prix", {"documentType": "A85"})):
        payload = _get({**params, "controlArea_Domain": ZONE_FR, **period}, token())
        out[key] = "\n".join(doc.decode("utf-8", "replace") for doc in _documents(payload))[:_RAW_LIMIT]
    return out
