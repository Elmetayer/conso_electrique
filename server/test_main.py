"""Tests du relais : python -m pytest server"""

import io
import json
import threading
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from http.server import ThreadingHTTPServer
from urllib.parse import parse_qs

import pytest

import historique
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


# ---------- Historique par couple PRM + token ----------
@pytest.fixture()
def history(server, monkeypatch, tmp_path):
    base, calls = server
    store = historique.Historique(str(tmp_path / "historique"))
    assert store.active, "cryptography manque : pip install -r server/requirements.txt"
    monkeypatch.setattr(main, "_historique", store)

    def upstream(api_type, query, auth):
        calls.append(query)
        q = parse_qs(query)
        t, end = (datetime.fromisoformat(q[k][0]) for k in ("dateDebut", "dateFin"))
        points = []
        while t < end:
            t += timedelta(minutes=30)
            points.append({"d": t.strftime("%Y-%m-%d %H:%M:%S"), "v": "250"})
        return 200, json.dumps({"grandeur": [{"unite": "W", "points": points}]}).encode()

    monkeypatch.setattr(main, "fetch_upstream", upstream)
    return base, calls, tmp_path / "historique"


HISTORY = "/api/historique?pointId=12345678901234"


def test_chaque_appel_est_enregistre_et_cumule(history):
    base, calls, _ = history
    get(base, path("2026-11-15", "2026-11-22"), H)
    get(base, path("2026-11-22", "2026-11-23"), H)
    main._cache.clear()  # comme après un redémarrage
    status, _, body = get(base, HISTORY, H)
    data = json.loads(body)
    assert status == 200 and data["actif"] and data["provisoires"] == []
    assert list(data["jours"]) == [f"2026-11-{d}" for d in range(15, 23)] and set(data["jours"].values()) == {48}
    assert data["plage_api"]["debut"] < "2026-11-15" < data["plage_api"]["fin"]
    days = json.loads(get(base, HISTORY + "&dateDebut=2026-11-21&dateFin=2026-11-23", H)[2])["jours"]
    assert list(days) == ["2026-11-21", "2026-11-22"]
    assert days["2026-11-21"][0] == [30, 250] and days["2026-11-21"][-1] == [1440, 250]
    assert len(calls) == 2  # lire l'historique n'appelle pas conso.boris.sh


def test_historique_illisible_sans_le_couple(history):
    base, _, folder = history
    get(base, path("2026-11-15", "2026-11-22"), H)
    wrong_token = get(base, HISTORY, {**H, "Authorization": "Bearer autre"})
    wrong_prm = get(base, "/api/historique?pointId=99999999999999", H)
    assert json.loads(wrong_token[2])["jours"] == {} and wrong_token[2] == wrong_prm[2] and wrong_token[0] == 200
    assert get(base, HISTORY, {"Origin": ORIGIN})[0] == 400
    assert get(base, HISTORY, {"Authorization": "Bearer abc"})[0] == 403
    [file] = folder.iterdir()
    raw = file.read_bytes()
    assert not any(x in raw or x in file.name.encode() for x in (b"12345678901234", b"abc|", b"2026-11", b"250"))
    renamed = folder / historique.pair_id("12345678901234", "autre")
    file.rename(renamed)  # même en trichant sur le nom, le contenu reste chiffré
    assert json.loads(get(base, HISTORY, {**H, "Authorization": "Bearer autre"})[2])["jours"] == {}


def test_un_refus_ne_cree_pas_d_historique(history, monkeypatch):
    base, _, folder = history
    monkeypatch.setattr(main, "fetch_upstream", lambda *a: (401, b'{"message": "token"}'))
    assert get(base, URL_PATH, H)[0] == 401
    assert not folder.exists()


def test_periode_sans_mesure(history, monkeypatch):
    base, _, _ = history
    monkeypatch.setattr(main, "fetch_upstream", lambda *a: (404, b'{"message": "no_data_found"}'))
    assert get(base, URL_PATH, H)[0] == 200
    assert set(json.loads(get(base, HISTORY, H)[2])["jours"].values()) == {0}


def test_effacer_l_historique(history):
    base, calls, folder = history
    get(base, URL_PATH, H)
    assert json.loads(get(base, HISTORY, {**H, "Authorization": "Bearer autre"}, "DELETE")[2]) == {"efface": False}
    assert json.loads(get(base, HISTORY, H, "DELETE")[2]) == {"efface": True}
    assert not list(folder.iterdir())
    assert get(base, URL_PATH, H)[1]["X-OptiWatt-Cache"] == "MISS" and len(calls) == 2  # mémoire vive effacée aussi
    assert get(base, HISTORY, {"Authorization": "Bearer abc"}, "DELETE")[0] == 403


def curve(day, n):
    return json.dumps({"grandeur": [{"points": [
        {"d": (datetime.fromisoformat(day) + timedelta(minutes=30 * (i + 1))).isoformat(), "v": 1} for i in range(n)]}]}).encode()


def test_jour_recent_incomplet_provisoire_puis_complete(tmp_path):
    h, kind = historique.Historique(str(tmp_path)), historique.CURVES[0]
    d, today = date(2026, 12, 27), date(2026, 12, 28)
    add = lambda n, when=today: h.add(kind, "1", "t", d, today, curve("2026-12-27", n), when)
    add(20)
    assert h.days(kind, "1", "t")["2026-12-27"]["ok"] is False
    add(48)
    assert h.days(kind, "1", "t")["2026-12-27"]["ok"] is True
    add(0, date(2027, 1, 15))  # une réponse vide n'efface rien
    assert len(h.days(kind, "1", "t")["2026-12-27"]["p"]) == 48


def test_fichier_illisible_jamais_ecrase(tmp_path, monkeypatch):
    h = historique.Historique(str(tmp_path))
    args = (historique.CURVES[0], "1", "t", date(2026, 11, 1), date(2026, 11, 2), curve("2026-11-01", 48), date(2026, 12, 1))
    assert h.add(*args)
    monkeypatch.setattr(h, "_read", lambda *a: (_ for _ in ()).throw(PermissionError()))
    before = (tmp_path / historique.pair_id("1", "t")).read_bytes()
    assert not h.add(*args)
    assert (tmp_path / historique.pair_id("1", "t")).read_bytes() == before


def test_sans_volume_historique_desactive(server):
    data = json.loads(get(server[0], HISTORY, H)[2])
    assert data["actif"] is False and data["jours"] == {}


def test_courbe_pas_encore_publiee(history, monkeypatch):
    base, _, folder = history
    enedis = json.dumps({"status": 404, "message": "The Enedis API returned an error", "error": {
        "error": "Not Found", "error_description": "La sous-ressource demandée n existe pas."}}, ensure_ascii=False).encode()
    monkeypatch.setattr(main, "fetch_upstream", lambda *a: (404, enedis))
    status, _, body = get(base, URL_PATH, H)
    assert status == 404 and json.loads(body)["code"] == "courbe_absente"
    assert not folder.exists()  # peut-être passager : rien n'est tenu pour définitif


@pytest.mark.parametrize("utc, fin", [("2027-01-01T23:22", "2027-01-01"), ("2027-01-02T07:00", "2027-01-02")])
def test_la_veille_n_est_proposee_que_le_matin(server, monkeypatch, utc, fin):
    now = datetime.fromisoformat(utc + "+00:00").timestamp()
    monkeypatch.setattr(main.time, "time", lambda: now)
    assert json.loads(get(server[0], HISTORY, H)[2])["plage_api"]["fin"] == fin
