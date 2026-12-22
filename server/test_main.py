"""Tests du relais : python -m pytest server"""

import io
import json
import threading
import time
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest

import main
import politique

ORIGIN = "https://elmetayer.github.io"
URL_PATH = "/api/courbe_de_charge_consommation?pointId=12345678901234&dateDebut=2026-11-15&dateFin=2026-11-22"


@pytest.fixture()
def server(monkeypatch):
    main._cache.clear()
    main._hits.clear()
    monkeypatch.setattr(main, "_politique", politique.Politique())
    monkeypatch.setattr(politique, "MIN_INTERVAL", 0)
    calls = []

    def fake_upstream(api_type, query, auth):
        calls.append((api_type, query, auth))
        return 200, b'{"grandeur": []}'

    monkeypatch.setattr(main, "fetch_upstream", fake_upstream)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), main.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}", calls
    srv.shutdown()


def get(base, path, headers=None, method="GET"):
    req = urllib.request.Request(base + path, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def test_healthz(server):
    status, _, body = get(server[0], "/healthz")
    assert status == 200 and b"OK" in body


def test_origine_refusee(server):
    status, _, body = get(server[0], URL_PATH, {"Origin": "https://evil.example", "Authorization": "Bearer t"})
    assert status == 403 and json.loads(body)["message"] == "Origine non autorisée"


def test_preflight(server):
    status, headers, _ = get(server[0], URL_PATH, {"Origin": ORIGIN}, method="OPTIONS")
    assert status == 204 and headers["Access-Control-Allow-Origin"] == ORIGIN


def test_type_inconnu_et_token_manquant(server):
    assert get(server[0], "/api/admin", {"Origin": ORIGIN, "Authorization": "Bearer t"})[0] == 404
    assert get(server[0], URL_PATH, {"Origin": ORIGIN})[0] == 400


def test_relai_puis_cache(server):
    base, calls = server
    h = {"Origin": ORIGIN, "Authorization": "Bearer abc"}
    s1, h1, b1 = get(base, URL_PATH, h)
    s2, h2, _ = get(base, URL_PATH, h)
    assert (s1, s2) == (200, 200)
    assert h1["X-OptiWatt-Cache"] == "MISS" and h2["X-OptiWatt-Cache"] == "HIT"
    assert h1["Access-Control-Allow-Origin"] == ORIGIN
    assert len(calls) == 1 and calls[0][0] == "courbe_de_charge_consommation" and calls[0][2] == "Bearer abc"


def test_cache_plafonne_et_expiration(monkeypatch):
    main._cache.clear()
    monkeypatch.setattr(main, "CACHE_MAX_ENTRIES", 3)
    for i in range(5):
        main.cache_store(f"k{i}", 200, b"{}", 1000 + i, 3600)
    assert list(main._cache) == ["k2", "k3", "k4"]  # les plus anciennes supprimées
    main.cache_store("k5", 200, b"{}", 1000 + 3600 + 3, 3600)
    assert list(main._cache) == ["k4", "k5"]  # k2 et k3 expirées


def test_limite_horaire_entsoe_par_ip(monkeypatch):
    main._hits.clear()
    monkeypatch.setattr(main, "MARKET_RATE_LIMIT", 2)
    assert main.allow_request("1.2.3.4", 1000) and main.allow_request("1.2.3.4", 1001)
    assert not main.allow_request("1.2.3.4", 1002)
    assert main.allow_request("1.2.3.4", 1000 + 3601)  # fenêtre glissante


def test_page_de_blocage_convertie(monkeypatch):
    monkeypatch.setattr(main, "_politique", politique.Politique())
    html = b"<!DOCTYPE html><title>Attention Required! | Cloudflare</title>"
    err = urllib.error.HTTPError("u", 403, "Forbidden", {}, io.BytesIO(html))
    monkeypatch.setattr(urllib.request, "urlopen", lambda *a, **k: (_ for _ in ()).throw(err))
    status, body = main.fetch_upstream("courbe_de_charge_consommation", "x=1", "Bearer t")
    data = json.loads(body)
    assert status == 403 and data["upstream_blocked"] is True and "bloquée" in data["message"]
    with pytest.raises(politique.Refus) as refus:  # plus aucun appel, pour personne
        main._politique.reserve("12345678901234", "1.2.3.4", time.time())
    assert refus.value.code == "pause" and refus.value.retry_after > 23 * 3600


H = {"Origin": ORIGIN, "Authorization": "Bearer abc"}


def path(debut, fin, prm="12345678901234"):
    return f"/api/courbe_de_charge_consommation?pointId={prm}&dateDebut={debut}&dateFin={fin}"


def test_quota_par_prm_toutes_ip_confondues(server):
    base, calls = server
    for i in range(3):
        assert get(base, path("2026-11-15", f"2026-11-{16 + i}"), {**H, "X-Forwarded-For": f"10.0.0.{i}"})[0] == 200
    status, headers, body = get(base, path("2026-11-15", "2026-11-20"), {**H, "X-Forwarded-For": "10.0.0.9"})
    assert status == 429 and json.loads(body)["code"] == "quota_prm"
    assert 0 < int(headers["Retry-After"]) <= 25 * 3600
    assert get(base, path("2026-11-15", "2026-11-16"), H)[0] == 200  # déjà en cache
    assert get(base, path("2026-11-15", "2026-11-16", "99999999999999"), H)[0] == 200  # autre PRM
    assert len(calls) == 4


def test_erreur_gardee_en_cache(server, monkeypatch):
    base, _ = server
    calls = []
    monkeypatch.setattr(main, "fetch_upstream", lambda *a: calls.append(a) or (401, b'{"message": "token"}'))
    assert [get(base, URL_PATH, H)[0] for _ in range(3)] == [401] * 3
    assert len(calls) == 1


@pytest.mark.parametrize("query", [
    "pointId=123&dateDebut=2026-11-15&dateFin=2026-11-16",
    "pointId=12345678901234&dateDebut=2026-11-15",
    "pointId=12345678901234&dateDebut=2026-11-15&dateFin=2026-11-16&x=1",
    "pointId=12345678901234&dateDebut=2026-11-16&dateFin=2026-11-16",
    "pointId=12345678901234&dateDebut=2026-11-01&dateFin=2026-11-16",
    "pointId=12345678901234&dateDebut=2999-11-01&dateFin=2999-11-02",
])
def test_requete_invalide_non_transmise(server, query):
    base, calls = server
    assert get(base, f"/api/courbe_de_charge_consommation?{query}", H)[0] == 400
    assert not calls


def test_demandes_simultanees_un_seul_appel(server, monkeypatch):
    base, _ = server
    calls, active, overlaps = [], [], []

    def slow(*a):
        calls.append(a)
        overlaps.append(bool(active))
        active.append(1)
        time.sleep(0.05)
        active.pop()
        return 200, b"{}"

    monkeypatch.setattr(main, "fetch_upstream", slow)
    paths = [URL_PATH] * 4 + [path("2026-11-15", "2026-11-16")]
    threads = [threading.Thread(target=get, args=(base, p, H)) for p in paths]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len(calls) == 2 and not any(overlaps)


def test_budget_du_jour(server):
    base, calls = server
    get(base, URL_PATH, H)
    status, _, body = get(base, "/api/budget?pointId=12345678901234", {"Origin": ORIGIN})
    assert status == 200 and json.loads(body)["possible"] == 2
    assert get(base, "/api/budget?pointId=1", {"Origin": ORIGIN})[0] == 400
    assert get(base, "/api/budget")[0] == 403
    assert len(calls) == 1
