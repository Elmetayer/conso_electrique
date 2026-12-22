"""Tests des règles d'appel à conso.boris.sh : python -m pytest server"""

import json
from datetime import date, datetime, timedelta, timezone

import pytest

import politique

NOON = datetime(2026, 12, 22, 11, tzinfo=timezone.utc).timestamp()  # midi à Paris
D, F = date(2026, 12, 20), date(2026, 12, 22)


def curve(debut, count):
    t0 = datetime.combine(debut, datetime.min.time())
    points = [{"d": str(t0 + timedelta(minutes=30 * (i + 1))), "v": "100"} for i in range(count)]
    return json.dumps({"grandeur": [{"points": points}]}).encode()


def refus(p, prm, ip, now):
    with pytest.raises(politique.Refus) as e:
        p.reserve(prm, ip, now)
    return e.value


def test_quota_remis_a_zero_a_minuit_heure_de_paris():
    p = politique.Politique()
    for _ in range(politique.PRM_DAILY_LIMIT):
        p.reserve("a", "ip", NOON)
    r = refus(p, "a", "ip", NOON)
    assert r.code == "quota_prm" and r.retry_after == 12 * 3600
    p.reserve("a", "ip", NOON + 12 * 3600)


def test_quotas_ip_et_relais(monkeypatch):
    monkeypatch.setattr(politique, "IP_DAILY_LIMIT", 2)
    monkeypatch.setattr(politique, "GLOBAL_DAILY_LIMIT", 3)
    p = politique.Politique()
    p.reserve("a", "ip1", NOON)
    p.reserve("b", "ip1", NOON)
    assert refus(p, "c", "ip1", NOON).code == "quota_ip"
    p.reserve("c", "ip2", NOON)  # le refus précédent n'a pas été compté
    assert refus(p, "d", "ip3", NOON).code == "quota_relais"


def test_pause_apres_429():
    p = politique.Politique()
    p.record(429, False, "7200", NOON)
    assert refus(p, "a", "ip", NOON).retry_after == 7200
    p.reserve("a", "ip", NOON + 7201)
    p.record(429, False, None, NOON)
    p.record(500, False, None, NOON)  # une panne ne suspend pas les autres PRM
    p.reserve("b", "ip", NOON + 7201)


def test_espacement_des_appels(monkeypatch):
    sleeps = []
    monkeypatch.setattr(politique.time, "sleep", sleeps.append)
    p = politique.Politique()
    p.wait_turn()
    assert not sleeps
    p.record(200, False, None, NOON)
    p.wait_turn()
    assert 0 < sleeps[0] <= politique.MIN_INTERVAL


def test_duree_de_cache():
    week, retry = politique.CACHE_DAYS * 86400, politique.RETRY_HOURS * 3600
    assert politique.cache_ttl(200, curve(D, 96), D, F) == week
    assert politique.cache_ttl(200, curve(D, 48), D, F) == retry  # la veille n'est pas publiée
    assert politique.cache_ttl(200, curve(D, 90), D, F) == retry  # dernier jour inachevé
    daily = json.dumps({"grandeur": [{"points": [{"d": "2026-12-20", "v": "1"}, {"d": "2026-12-21", "v": "2"}]}]}).encode()
    assert politique.cache_ttl(200, daily, D, F) == week
    assert politique.cache_ttl(200, b"{}", D, F) == retry
    assert politique.cache_ttl(401, b"{}", D, F) == retry
    assert politique.cache_ttl(502, b"{}", D, F) == politique.SERVER_ERROR_TTL


def test_compteurs_et_pause_survivent_au_redemarrage(tmp_path):
    f = str(tmp_path / "compteurs.json")
    p = politique.Politique(f)
    for _ in range(politique.PRM_DAILY_LIMIT):
        p.reserve("12345678901234", "1.2.3.4", NOON)
    text = open(f).read()
    assert "12345678901234" not in text and "1.2.3.4" not in text
    assert refus(politique.Politique(f), "12345678901234", "autre", NOON).code == "quota_prm"
    p.record(403, True, None, NOON)
    assert refus(politique.Politique(f), "b", "autre", NOON).code == "pause"
    politique.Politique(f).reserve("12345678901234", "1.2.3.4", NOON + 25 * 3600)  # le lendemain


def test_fichier_illisible_ou_dossier_absent(tmp_path):
    f = tmp_path / "compteurs.json"
    f.write_text("{")
    politique.Politique(str(f)).reserve("a", "ip", NOON)
    politique.Politique(str(tmp_path / "absent" / "c.json")).reserve("a", "ip", NOON)


def test_budget(monkeypatch):
    p = politique.Politique()
    p.reserve("a", "ip", NOON)
    b = p.budget("a", "ip", NOON)
    assert b["prm"] == {"restant": 2, "limite": 3} and b["relais"]["restant"] == 99 and b["possible"] == 2
    assert b["remise_a_zero_s"] == 12 * 3600
    assert p.budget(None, "ip", NOON)["possible"] == 3
    monkeypatch.setattr(politique, "GLOBAL_DAILY_LIMIT", 2)
    assert p.budget("a", "ip", NOON)["possible"] == 1
    p.record(403, True, None, NOON)
    assert p.budget("a", "ip", NOON)["possible"] == 0
