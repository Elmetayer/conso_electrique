"""Tests de l'archive Ecowatt et du client RTE : python -m pytest server"""

import json
import urllib.request

import ecowatt_archive as ea
import rte

PAYLOAD = {"signals": [
    {"GenerationFichier": "2026-11-30T12:00:00+01:00", "jour": "2026-11-30T00:00:00+01:00", "dvalue": 2,
     "message": "Système tendu", "values": [{"pas": h, "hvalue": 3 if h in (18, 19) else 2 if h in (8, 9, 17, 20) else 1} for h in reversed(range(24))]},
    {"GenerationFichier": "2026-11-30T12:00:00+01:00", "jour": "2026-12-01T00:00:00+01:00", "dvalue": 1,
     "values": [{"pas": h, "hvalue": 1} for h in range(24)]},
]}


def test_lecture_des_signaux():
    days = ea.parse_signals(PAYLOAD, "x")
    assert sorted(days) == ["2026-11-30", "2026-12-01"]
    assert days["2026-11-30"]["d"] == 2
    assert days["2026-11-30"]["h"][18] == 3 and days["2026-11-30"]["h"][0] == 1 and len(days["2026-11-30"]["h"]) == 24


def test_fusion_mensuelle(tmp_path):
    (tmp_path / "2026-11.json").write_text(json.dumps({"source": ea.SOURCE, "jours": {
        "2026-11-29": {"d": 1, "h": [1] * 24, "maj": "ancien"},
        "2026-11-30": {"d": 1, "h": [1] * 24, "maj": "prévision de la veille"}}}))
    changed = ea.merge(tmp_path, ea.parse_signals(PAYLOAD, "x"))
    assert sorted(p.name for p in changed) == ["2026-11.json", "2026-12.json"]
    nov = json.loads((tmp_path / "2026-11.json").read_text())["jours"]
    assert nov["2026-11-29"]["maj"] == "ancien"  # jour passé conservé
    assert nov["2026-11-30"]["d"] == 2  # dernière publication retenue
    assert ea.merge(tmp_path, ea.parse_signals(PAYLOAD, "x")) == []  # rien de neuf : aucun fichier réécrit


def test_client_rte_jeton_puis_api(monkeypatch):
    calls = []

    class Res:
        def __init__(self, body): self.body = json.dumps(body).encode()
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def read(self): return self.body

    def urlopen(req, timeout):
        calls.append((req.get_method(), req.full_url, req.headers.get("Authorization")))
        if req.full_url.endswith("/token/oauth/"):
            return Res({"access_token": "tok", "expires_in": 7200})
        return Res(PAYLOAD)

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    c = rte.RteClient("id", "secret")
    assert c.get("ecowatt/v5/signals")["signals"][0]["dvalue"] == 2
    c.get("ecowatt/v5/signals")
    assert [m for m, *_ in calls] == ["POST", "GET", "GET"]  # jeton réutilisé
    assert calls[0][2] == "Basic aWQ6c2VjcmV0" and calls[1][2] == "Bearer tok"


def test_main_ecrit_les_fichiers(monkeypatch, tmp_path):
    monkeypatch.setattr(rte.RteClient, "get", lambda self, path, params=None: PAYLOAD)
    monkeypatch.setenv("RTE_ECOWATT_ID", "id")
    monkeypatch.setenv("RTE_ECOWATT_SECRET", "s")
    assert ea.main(["--out", str(tmp_path)]) == 0
    assert (tmp_path / "2026-12.json").exists()
