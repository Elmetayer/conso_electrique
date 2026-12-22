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
