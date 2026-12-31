"""Tests de la copie Tempo : python -m pytest server"""

import json

import pytest

import tempo_archive as ta

CAL = "date,couleur,saison\n2026-12-29,bleu,x\n2026-12-30,rouge,x\n2026-12-31,blanc,x\n"
HEAD = "date_effet,option,puissance_kva,composante,valeur,unite,ht_ttc,source_id\n"


def grid(effet, value=10.0):
    return "".join(f"{effet},tempo,{kva},kwh_{c}_{h},{value + i},ceur_kwh,{t},s\n"
                   for kva in (6, 9) for i, (c, h) in enumerate((c, h) for c in ta.COLORS for h in ("hp", "hc"))
                   for t in ("TTC",)) + f"{effet},tempo,6,kwh_bleu_hp,1,ceur_kwh,HT,s\n"


def test_calendrier():
    assert ta.calendar(CAL) == {"debut": "2026-12-29", "fin": "2026-12-31", "jours": {"2026-12-30": "rouge", "2026-12-31": "blanc"}}
    with pytest.raises(ValueError):  # un jour manquant passerait pour bleu
        ta.calendar(CAL.replace("2026-12-30,rouge,x\n", ""))


def test_bareme_en_vigueur():
    p = ta.prices(HEAD + grid("2026-02-01", 5) + grid("2026-08-01") + grid("2027-02-01", 50), "2026-12-31")
    assert (p["effet"], p["kva"]) == ("2026-08-01", [6, 9])
    assert p["prix"]["bleu"] == {"hp": 0.1, "hc": 0.11} and p["prix"]["rouge"]["hc"] == 0.15
    with pytest.raises(ValueError):
        ta.prices(HEAD + "2026-08-01,tempo,6,kwh_bleu_hp,16.54,ceur_kwh,TTC,s\n", "2026-12-31")


def test_source_illisible_garde_l_ancien_fichier(monkeypatch, tmp_path):
    out = tmp_path / "t.json"
    monkeypatch.setattr(ta, "_get", lambda name: CAL if "tempo-" in name else HEAD + grid("2026-08-01"))
    assert ta.main(["--out", str(out)]) == 0
    kept = out.read_text()
    assert json.loads(kept)["fin"] == "2026-12-31"
    monkeypatch.setattr(ta, "_get", lambda name: "<html>")
    assert ta.main(["--out", str(out)]) == 1 and out.read_text() == kept
