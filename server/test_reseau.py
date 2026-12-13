"""Tests du déséquilibre RTE : python -m pytest server"""

import json
import threading
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer

import pytest

import main
import marche
import reseau
import rte
from test_main import ORIGIN, get

# Format supposé (à confirmer sur une vraie réponse) : séries > valeurs datées
PAYLOAD = {"imbalance_data": [{"start_date": "2026-11-19T00:00:00+01:00", "end_date": "2026-11-20T00:00:00+01:00", "values": [
    {"start_date": "2026-11-19T18:00:00+01:00", "end_date": "2026-11-19T18:15:00+01:00", "system_imbalance": -1250.4, "updated_date": "x"},
    {"start_date": "2026-11-19T18:15:00+01:00", "end_date": "2026-11-19T18:30:00+01:00", "system_imbalance": -980},
    {"start_date": "2026-11-19T17:30:00Z", "end_date": "2026-11-19T17:45:00Z", "system_imbalance": 310},
]}]}


def test_lecture_desequilibre_heure_de_paris():
    pts, field = reseau.parse_imbalance(PAYLOAD)
    assert field == "system_imbalance"
    assert pts == [["2026-11-19T18:00", -1250.4], ["2026-11-19T18:15", -980.0], ["2026-11-19T18:30", 310.0]]  # 17:30Z = 18:30 Paris


def test_format_inattendu_explicite():
    with pytest.raises(marche.MarketError, match="clés"):
        reseau.parse_imbalance({"autre": []})
    with pytest.raises(marche.MarketError, match="champs : start_date, end_date, prix"):
        reseau.parse_imbalance({"imbalance_data": [{"values": [{"start_date": "2026-11-19T18:00:00+01:00", "end_date": "x", "prix": "a"}]}]})


def test_dates_au_format_rte():
    assert reseau.iso_paris(datetime(2026, 10, 31, 23, 0, tzinfo=timezone.utc)) == "2026-11-01T00:00:00+01:00"
    assert reseau.iso_paris(datetime(2026, 6, 30, 22, 0, tzinfo=timezone.utc)) == "2026-07-01T00:00:00+02:00"


def test_fetch_month_borne_au_present(monkeypatch):
    seen = {}
    monkeypatch.setattr(rte.RteClient, "get", lambda self, path, params=None: seen.update(path=path, **params) or PAYLOAD)
    monkeypatch.setattr(reseau, "_client", rte.RteClient("id", "s"))
    assert reseau.fetch_month("2026-11")[0] == ["2026-11-19T18:00", -1250.4]
    assert seen["path"] == "balancing_energy/v4/imbalance_data" and seen["start_date"] == "2026-11-01T00:00:00+01:00"


@pytest.fixture()
def server(monkeypatch):
    main._imbalance.clear()
    main._live.clear()
    main._hits.clear()
    calls = []
    monkeypatch.setenv("RTE_BALANCING_ID", "id")
    monkeypatch.setenv("RTE_BALANCING_SECRET", "s")
    monkeypatch.setattr(reseau, "fetch_month", lambda m: calls.append(m) or [[f"{m}-19T18:00", -1250.4]])
    monkeypatch.setattr(reseau, "fetch_recent", lambda: calls.append("recent") or [["2026-12-13T13:45", 420.0], ["2026-12-13T14:00", -850.5]])
    monkeypatch.setattr(reseau, "fetch_raw", lambda day: {"imbalance_data": [], "jour": day})
    srv = ThreadingHTTPServer(("127.0.0.1", 0), main.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}", calls
    srv.shutdown()


def test_route_desequilibre_et_cache(server):
    base, calls = server
    path = "/api/desequilibre?debut=2026-11-01&fin=2026-11-30"
    s1, h1, b1 = get(base, path, {"Origin": ORIGIN})
    s2, h2, _ = get(base, path, {"Origin": ORIGIN})
    assert (s1, s2) == (200, 200) and (h1["X-OptiWatt-Cache"], h2["X-OptiWatt-Cache"]) == ("MISS", "HIT")
    assert json.loads(b1)["points"] == [["2026-11-19T18:00", -1250.4]] and calls == ["2026-11"]


def test_route_brute_et_erreurs(server, monkeypatch):
    base, _ = server
    s, _, b = get(base, "/api/desequilibre/brut?jour=2026-11-19", {"Origin": ORIGIN})
    assert s == 200 and json.loads(b)["jour"] == "2026-11-19"
    assert get(base, "/api/desequilibre/brut?jour=hier", {"Origin": ORIGIN})[0] == 400
    monkeypatch.delenv("RTE_BALANCING_ID")
    assert get(base, "/api/desequilibre?debut=2026-11-01&fin=2026-11-02", {"Origin": ORIGIN})[0] == 503


def test_dernier_sans_origin_et_cache(server):
    base, calls = server
    s1, h1, b1 = get(base, "/api/desequilibre/dernier")  # objet connecté : pas d'Origin
    s2, h2, _ = get(base, "/api/desequilibre/dernier", {"Origin": ORIGIN})
    body = json.loads(b1)
    assert (s1, s2) == (200, 200) and (h1["X-OptiWatt-Cache"], h2["X-OptiWatt-Cache"]) == ("MISS", "HIT")
    assert body["heure"] == "2026-12-13T14:00" and body["mw"] == -850.5 and calls == ["recent"]
    assert get(base, "/api/desequilibre/dernier", {"Origin": "https://evil.example"})[0] == 403
    assert get(base, "/api/desequilibre?debut=2026-11-01&fin=2026-11-02")[0] == 403  # les autres routes restent fermées


def test_fetch_recent_six_heures(monkeypatch):
    seen = {}
    monkeypatch.setattr(rte.RteClient, "get", lambda self, path, params=None: seen.update(**params) or PAYLOAD)
    monkeypatch.setattr(reseau, "_client", rte.RteClient("id", "s"))
    assert reseau.fetch_recent()[-1] == ["2026-11-19T18:30", 310.0]
    t0, t1 = (datetime.fromisoformat(seen[k]) for k in ("start_date", "end_date"))
    assert t1 - t0 == timedelta(hours=6)
