"""Tests du déséquilibre (ENTSO-E 17.1.H et 17.1.G) : python -m pytest server"""

import io
import json
import threading
import time
import zipfile
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer

import pytest

import main
import marche
import reseau
from test_main import ORIGIN, get

NS = 'xmlns="urn:iec62325.351:tc57wg16:451-6:balancingdocument:4:4"'

# Volumes (MWh par quart d'heure) : 18:00 et 18:15 Paris en déficit, 18:30 en excédent.
VOLUMES = f"""<?xml version="1.0" encoding="UTF-8"?>
<Balancing_MarketDocument {NS}><type>A86</type>
 <TimeSeries><businessType>A19</businessType><flowDirection.direction>A02</flowDirection.direction>
  <quantity_Measure_Unit.name>MWH</quantity_Measure_Unit.name><curveType>A01</curveType>
  <Period><timeInterval><start>2026-11-19T17:00Z</start><end>2026-11-19T17:30Z</end></timeInterval>
   <resolution>PT15M</resolution>
   <Point><position>1</position><quantity>312.6</quantity><secondaryQuantity>1</secondaryQuantity></Point>
   <Point><position>2</position><quantity>245</quantity></Point>
  </Period></TimeSeries>
 <TimeSeries><businessType>A19</businessType><flowDirection.direction>A01</flowDirection.direction>
  <quantity_Measure_Unit.name>MWH</quantity_Measure_Unit.name><curveType>A01</curveType>
  <Period><timeInterval><start>2026-11-19T17:30Z</start><end>2026-11-19T17:45Z</end></timeInterval>
   <resolution>PT15M</resolution><Point><position>1</position><quantity>77.5</quantity></Point>
  </Period></TimeSeries>
</Balancing_MarketDocument>""".encode()

PRICES = f"""<?xml version="1.0" encoding="UTF-8"?>
<Balancing_MarketDocument {NS}><type>A85</type>
 <TimeSeries><businessType>A19</businessType><curveType>A01</curveType>
  <Period><timeInterval><start>2026-11-19T17:00Z</start><end>2026-11-19T17:30Z</end></timeInterval>
   <resolution>PT15M</resolution>
   <Point><position>1</position><imbalance_Price.amount>182.4</imbalance_Price.amount></Point>
   <Point><position>2</position><imbalance_Price.amount>150</imbalance_Price.amount></Point>
  </Period></TimeSeries>
</Balancing_MarketDocument>""".encode()

NO_DATA = b"""<?xml version="1.0" encoding="UTF-8"?><Acknowledgement_MarketDocument xmlns="urn:x">
<Reason><code>999</code><text>No matching data found for Data item TOTAL_IMBALANCE_VOLUMES</text></Reason>
</Acknowledgement_MarketDocument>"""


def zipped(*docs: bytes) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for i, d in enumerate(docs):
            z.writestr(f"{i:03d}-DOC.xml", d)
    return buf.getvalue()


def test_volumes_en_mw_signes_et_zip():
    vol = reseau.parse_volumes(zipped(VOLUMES))
    t = datetime(2026, 11, 19, 17, 0, tzinfo=timezone.utc)
    assert vol[t] == pytest.approx(-1250.4)  # 312,6 MWh en 15 min = 1 250,4 MW, sens A02 = déficit
    assert vol[t + timedelta(minutes=30)] == pytest.approx(310.0)


def test_fusion_volumes_et_prix_heure_de_paris():
    t0, t1 = marche.month_bounds("2026-11")
    pts = reseau.merge(reseau.parse_volumes(VOLUMES), reseau.parse_prices(zipped(PRICES)), t0, t1)
    assert pts == [["2026-11-19T18:00", -1250.4, 182.4], ["2026-11-19T18:15", -980.0, 150.0],
                   ["2026-11-19T18:30", 310.0, None]]


def test_double_prix_selon_le_sens():
    assert reseau.pick_price({"A04": 40.0, "A05": 210.0}, -500) == 210.0
    assert reseau.pick_price({"A04": 40.0, "A05": 210.0}, 300) == 40.0
    assert reseau.pick_price({"": 99.0}, -5) == 99.0 and reseau.pick_price(None, 1) is None
    cat = PRICES.replace(b"<imbalance_Price.amount>150</imbalance_Price.amount>",
                         b"<imbalance_Price.amount>150</imbalance_Price.amount><imbalance_Price.category>A05</imbalance_Price.category>")
    assert reseau.parse_prices(cat)[datetime(2026, 11, 19, 17, 15, tzinfo=timezone.utc)] == {"A05": 150.0}


def test_pas_de_donnees_et_erreur():
    assert reseau.parse_volumes(zipped(NO_DATA)) == {}
    with pytest.raises(marche.MarketError, match="Invalid"):
        reseau.parse_volumes(NO_DATA.replace(b"No matching data found for Data item TOTAL_IMBALANCE_VOLUMES", b"Invalid parameter"))


def test_fetch_month_parametres_et_prix_facultatif(monkeypatch):
    seen = []

    def fake_get(params, token):
        seen.append(params)
        if params["documentType"] == "A85":
            raise marche.MarketError(502, "ENTSO-E indisponible")
        return zipped(VOLUMES)

    monkeypatch.setattr(reseau, "_get", fake_get)
    monkeypatch.setenv("ENTSOE_TOKEN", "t")
    assert reseau.fetch_month("2026-11")[0] == ["2026-11-19T18:00", -1250.4, None]
    vol = seen[0]
    assert (vol["documentType"], vol["businessType"], vol["controlArea_Domain"]) == ("A86", "A19", marche.ZONE_FR)
    assert vol["periodStart"] == "202610312300" and seen[1]["documentType"] == "A85"


def test_fetch_recent_vingt_quatre_heures(monkeypatch):
    seen = {}
    monkeypatch.setattr(reseau, "_get", lambda params, token: seen.update(params) or NO_DATA)
    assert reseau.fetch_recent() == []
    t0, t1 = (datetime.strptime(seen[k], "%Y%m%d%H%M") for k in ("periodStart", "periodEnd"))
    assert t1 - t0 == timedelta(hours=24)


@pytest.fixture()
def server(monkeypatch):
    main._imbalance.clear()
    main._live.clear()
    main._hits.clear()
    calls = []
    monkeypatch.setenv("ENTSOE_TOKEN", "t")
    monkeypatch.setattr(reseau, "fetch_month", lambda m: calls.append(m) or [[f"{m}-19T18:00", -1250.4, 182.4]])
    monkeypatch.setattr(reseau, "fetch_recent", lambda: calls.append("recent") or [["2026-12-13T13:45", 420.0, 60.0], ["2026-12-13T14:00", -850.5, 190.0]])
    monkeypatch.setattr(reseau, "fetch_raw", lambda day: {"volumes": "<xml/>", "jour": day})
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
    body = json.loads(b1)
    assert body["points"] == [["2026-11-19T18:00", -1250.4, 182.4]] and calls == ["2026-11"]
    assert "ENTSO-E" in body["source"]


def test_route_brute_et_erreurs(server, monkeypatch):
    base, _ = server
    s, _, b = get(base, "/api/desequilibre/brut?jour=2026-11-19", {"Origin": ORIGIN})
    assert s == 200 and json.loads(b)["jour"] == "2026-11-19"
    assert get(base, "/api/desequilibre/brut?jour=hier", {"Origin": ORIGIN})[0] == 400
    monkeypatch.delenv("ENTSOE_TOKEN")
    assert get(base, "/api/desequilibre?debut=2026-11-01&fin=2026-11-02", {"Origin": ORIGIN})[0] == 503


def test_dernier_sans_origin_et_cache(server):
    base, calls = server
    s1, h1, b1 = get(base, "/api/desequilibre/dernier")  # objet connecté : pas d'Origin
    s2, h2, _ = get(base, "/api/desequilibre/dernier", {"Origin": ORIGIN})
    body = json.loads(b1)
    assert (s1, s2) == (200, 200) and (h1["X-OptiWatt-Cache"], h2["X-OptiWatt-Cache"]) == ("MISS", "HIT")
    assert body["heure"] == "2026-12-13T14:00" and body["mw"] == -850.5 and body["prix_ecart"] == 190.0
    assert len(body["heures"]) == 24
    assert calls == ["recent"]
    assert get(base, "/api/desequilibre/dernier", {"Origin": "https://evil.example"})[0] == 403
    assert get(base, "/api/desequilibre?debut=2026-11-01&fin=2026-11-02")[0] == 403  # les autres routes restent fermées


OLD, NEW = [["2026-12-13T14:00", -850.5, 190.0]], [["2026-12-13T14:15", 300.0, 50.0]]
T0 = 1_797_000_000.0


def wait_refresh():
    assert main._refresh_lock.acquire(timeout=5)  # rendu à la fin du rafraîchissement
    main._refresh_lock.release()


@pytest.fixture()
def live():
    main._live.clear()
    main._hits.clear()
    main._live["recent"] = (T0, OLD)
    yield
    wait_refresh()
    main._live.clear()
    main._hits.clear()


def test_dernier_perime_repond_sans_attendre(live, monkeypatch):
    gate, calls = threading.Event(), []
    monkeypatch.setattr(reseau, "fetch_recent", lambda: calls.append(1) or gate.wait(5) and NEW)
    now = T0 + 20 * 60
    try:
        t = time.monotonic()
        answers = [main.get_latest_imbalance("ip", now)[:2] for _ in range(3)]
        assert time.monotonic() - t < 1  # ENTSO-E n'a pas encore répondu
        assert answers == [(OLD[0], "STALE")] * 3
    finally:
        gate.set()
    wait_refresh()
    assert calls == [1]  # un seul téléchargement pour les trois appels
    assert main.get_latest_imbalance("ip", now)[:2] == (NEW[0], "HIT")


@pytest.mark.parametrize("panne", [marche.MarketError(502, "panne"), ValueError("réponse illisible"), None])
def test_dernier_garde_la_valeur_si_entsoe_echoue(live, monkeypatch, panne):
    calls = []

    def fetch():
        calls.append(1)
        if panne:
            raise panne
        return []  # réponse vide

    monkeypatch.setattr(reseau, "fetch_recent", fetch)
    for n in (1, 2):  # le verrou est rendu : l'appel suivant réessaie
        assert main.get_latest_imbalance("ip", T0 + 1200)[:2] == (OLD[0], "STALE")
        wait_refresh()
        assert len(calls) == n


def test_dernier_perime_sans_quota_repond_quand_meme(live, monkeypatch):
    calls = []
    monkeypatch.setattr(reseau, "fetch_recent", lambda: calls.append(1) or NEW)
    monkeypatch.setattr(main, "MARKET_RATE_LIMIT", 0)
    assert main.get_latest_imbalance("ip", T0 + 1200)[:2] == (OLD[0], "STALE")
    wait_refresh()
    assert calls == []


def test_dernier_trop_ancien_attend_entsoe(live, monkeypatch):
    monkeypatch.setattr(reseau, "fetch_recent", lambda: NEW)
    assert main.get_latest_imbalance("ip", T0 + 25 * 3600)[:2] == (NEW[0], "MISS")


def test_dernier_a_froid_un_seul_telechargement(live, monkeypatch):
    main._live.clear()
    calls, answers = [], []
    monkeypatch.setattr(reseau, "fetch_recent", lambda: calls.append(1) or time.sleep(0.2) or NEW)
    threads = [threading.Thread(target=lambda: answers.append(main.get_latest_imbalance("ip", T0)[:2])) for _ in range(3)]
    for th in threads:
        th.start()
    for th in threads:
        th.join(5)
    assert calls == [1] and sorted(o for _, o in answers) == ["HIT", "HIT", "MISS"]


def test_moyennes_horaires_du_jour():
    now = datetime(2026, 12, 13, 13, 30, tzinfo=timezone.utc).timestamp()  # 14 h 30 à Paris
    pts = [["2026-12-12T23:45", 999.0, None], ["2026-12-13T13:45", 400.0, None], ["2026-12-13T14:00", -800.0, None],
           ["2026-12-13T14:15", -600.0, None]]
    h = main.hourly_today(pts, now)
    assert h[13] == 400 and h[14] == -700 and h[23] is None
