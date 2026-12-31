"""Tests du relevé des offres : python -m pytest server"""

import json

import pytest

import offres_archive as oa

COLS = ("date_releve,reseau,puissance_kva,option,fournisseur,offre,type_prix,offre_verte,abonnement_mensuel_ttc_eur,"
        "prix_kwh_base_ttc_eur,prix_kwh_hp_ttc_eur,prix_kwh_hc_ttc_eur,trv_grille_date_effet,trv_abonnement_mensuel_ttc_eur,"
        "trv_prix_kwh_base_ttc_eur,trv_prix_kwh_hp_ttc_eur,trv_prix_kwh_hc_ttc_eur")


def line(date="2026-12-25", net="enedis", opt="base", name="Offre", base="0.18", hp="", hc=""):
    return f"{date},{net},6,{opt},Test,{name},prix fixe,true,15.5,{base},{hp},{hc},2026-08-01,15.86,0.2001,0.2142,0.1589"


def source(*extra):
    return "\n".join([COLS, *(line(name=f"Offre {i}") for i in range(oa.MIN_OFFERS)), *extra])


def test_dernier_releve_enedis_seulement():
    d = oa.convert(source(line(date="2026-12-18", name="Ancienne"), line(net="ELD", name="Autre réseau"),
                          line(opt="hp_hc", name="HC", base="", hp="0.21", hc="0.15")))
    names = {o["o"] for o in d["offres"]}
    assert d["releve"] == "2026-12-25" and not names & {"Ancienne", "Autre réseau"}
    hc = next(o for o in d["offres"] if o["o"] == "HC")
    assert (hc["opt"], hc["hp"], hc["hc"], hc["abo"], hc["vert"]) == ("hchp", 0.21, 0.15, 15.5, True) and "base" not in hc
    assert [(t["opt"], t["kva"]) for t in d["trv"]] == [("base", 6), ("hchp", 6)]


def test_lignes_incompletes_et_doublons_ecartes():
    d = oa.convert(source(line(name="Sans prix", base=""), line(name="Aberrante", base="18.5"), line(name="Offre 0"),
                          line(opt="hp_hc", name="TEMPO", base="")))
    assert len(d["offres"]) == oa.MIN_OFFERS
    assert [o["o"] for o in d["autres"]] == ["Aberrante", "Sans prix", "TEMPO"]
    assert d["tempo"] == {"6": 15.5}


def test_source_vide_ou_trop_courte_refusee(tmp_path):
    with pytest.raises(ValueError):
        oa.convert(COLS)
    src = tmp_path / "s.csv"
    src.write_text(COLS + "\n" + line())
    out = tmp_path / "o.json"
    assert oa.main(["--csv", str(src), "--out", str(out)]) == 1 and not out.exists()
    src.write_text(source())
    assert oa.main(["--csv", str(src), "--out", str(out)]) == 0
    assert len(json.loads(out.read_text())["offres"]) == oa.MIN_OFFERS
