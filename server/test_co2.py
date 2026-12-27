"""Tests de l'intensité carbone (éCO2mix) : python -m pytest server"""

import json
import threading
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer

import pytest

import co2
import main
from test_main import ORIGIN, get

# Réponse ODRE : deux quarts d'heure à 10 h (Paris), un à 11 h, une prévision sans CO2 (ignorée),
# et un point de la veille.
PAYLOAD = json.dumps({"total_count": 5, "results": [
    {"date_heure": "2026-12-27T09:15:00+00:00", "taux_co2": 20},
    {"date_heure": "2026-12-27T09:00:00+00:00", "taux_co2": 16},
    {"date_heure": "2026-12-27T10:00:00+00:00", "taux_co2": 31.4},
    {"date_heure": "2026-12-28T10:00:00+00:00", "taux_co2": None},
    {"date_heure": "2026-12-26T22:45:00+00:00", "taux_co2": 40},
]}).encode()
NOW = datetime(2026, 12, 27, 10, 40, tzinfo=timezone.utc)


def test_parse_trie_et_ignore_les_vides():
    pts = co2.parse(PAYLOAD)
    assert [g for _, g in pts] == [40, 16, 20, 31]
    assert pts[0][0] == datetime(2026, 12, 26, 22, 45, tzinfo=timezone.utc)


def test_summary_moyennes_horaires_du_jour():
    s = co2.summary(co2.parse(PAYLOAD), NOW)
    assert s["heure"] == "2026-12-27T11:00" and s["g"] == 31
    assert s["heures"][10] == 18 and s["heures"][11] == 31
    assert s["heures"][0] is None  # 22:45 UTC la veille = 23:45 Paris, pas aujourd'hui
    assert len(s["heures"]) == 24 and s["age_min"] == 25


def test_minuit_paris():
    assert co2.paris_midnight_utc(NOW) == datetime(2026, 12, 26, 23, 0, tzinfo=timezone.utc)
    assert co2.paris_midnight_utc(datetime(2026, 7, 1, 12, tzinfo=timezone.utc)) == datetime(2026, 6, 30, 22, 0, tzinfo=timezone.utc)


def test_requete_odre(monkeypatch):
    seen = {}

    class Res:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return PAYLOAD

    monkeypatch.setattr(co2.urllib.request, "urlopen", lambda req, timeout: seen.update(url=req.full_url) or Res())
    co2.fetch_today(NOW)
    assert "taux_co2+is+not+null" in seen["url"] and "2026-12-26T23%3A00%3A00%2B00%3A00" in seen["url"]


@pytest.fixture()
def server(monkeypatch):
    main._live.clear()
    main._hits.clear()
    calls = []
    monkeypatch.setattr(co2, "fetch_today", lambda now=None: calls.append(1) or co2.parse(PAYLOAD))
    monkeypatch.setattr(main.time, "time", lambda: NOW.timestamp())
    srv = ThreadingHTTPServer(("127.0.0.1", 0), main.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}", calls
    srv.shutdown()


def test_route_sans_origin_et_cache(server):
    base, calls = server
    s1, h1, b1 = get(base, "/api/co2/aujourdhui")
    s2, h2, _ = get(base, "/api/co2/aujourdhui", {"Origin": ORIGIN})
    assert (s1, s2) == (200, 200) and (h1["X-OptiWatt-Cache"], h2["X-OptiWatt-Cache"]) == ("MISS", "HIT")
    body = json.loads(b1)
    assert body["g"] == 31 and body["heures"][10] == 18 and "éCO2mix" in body["source"]
    assert calls == [1]
    assert get(base, "/api/co2/aujourdhui", {"Origin": "https://evil.example"})[0] == 403


def test_route_vide(server, monkeypatch):
    monkeypatch.setattr(co2, "fetch_today", lambda now=None: [])
    assert get(server[0], "/api/co2/aujourdhui")[0] == 404
