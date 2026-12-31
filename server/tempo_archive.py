"""Copie quotidienne des couleurs Tempo et des prix de l'option Tempo du tarif réglementé.

Source : Jour Tempo (https://jourtempo.fr, Licence Ouverte 2.0), qui reprend les couleurs publiées par RTE
et les barèmes de la CRE. Écrit un fichier léger que le site lit sur la branche « donnees »
(.github/workflows/offres.yml).

Format : {"source", "licence", "debut", "fin", "jours": {"AAAA-MM-JJ": "blanc" | "rouge"},
  "effet": date d'effet du barème, "kva": puissances proposées,
  "prix": {"bleu": {"hp", "hc"}, "blanc": …, "rouge": …}}   en €/kWh TTC.
Un jour entre debut et fin qui n'est pas dans "jours" est bleu.

Usage : python server/tempo_archive.py --out data/offres/tempo.json
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import sys
import urllib.request
from datetime import date
from pathlib import Path

BASE = "https://jourtempo.fr/api/v1/"
META = {"source": "Jour Tempo (https://jourtempo.fr) : couleurs RTE, barèmes CRE", "licence": "Licence Ouverte 2.0"}
COLORS = ("bleu", "blanc", "rouge")


def _rows(text: str) -> list[dict]:
    return list(csv.DictReader(io.StringIO(text.lstrip("\ufeff"))))


def calendar(text: str) -> dict:
    """tempo-historique.csv -> debut, fin et jours blancs ou rouges. ValueError si un jour manque."""
    days = {r["date"]: r["couleur"] for r in _rows(text) if r.get("couleur") in COLORS}
    if not days:
        raise ValueError("aucune couleur dans le fichier source")
    first, last = min(days), max(days)
    expected = (date.fromisoformat(last) - date.fromisoformat(first)).days + 1
    if len(days) != expected:
        raise ValueError(f"{expected - len(days)} jours sans couleur entre {first} et {last}")
    return {"debut": first, "fin": last, "jours": {d: c for d, c in sorted(days.items()) if c != "bleu"}}


def prices(text: str, today: str) -> dict:
    """trve-historique.csv -> prix TTC du barème Tempo en vigueur. ValueError s'il est incomplet."""
    rows = [r for r in _rows(text) if r.get("option") == "tempo" and r["date_effet"] <= today]
    if not rows:
        raise ValueError("aucun barème Tempo dans le fichier source")
    effet = max(r["date_effet"] for r in rows)
    found: dict[str, set] = {}
    for r in rows:
        if r["date_effet"] == effet and r["ht_ttc"] == "TTC" and r["unite"] == "ceur_kwh":
            found.setdefault(r["composante"], set()).add(round(float(r["valeur"]) / 100, 6))
    out = {}
    for c in COLORS:
        for h in ("hp", "hc"):
            values = found.get(f"kwh_{c}_{h}", set())
            if len(values) != 1:  # le prix du kWh Tempo est le même à toutes les puissances
                raise ValueError(f"prix {c} {h} : {len(values)} valeur(s) au {effet}")
            out.setdefault(c, {})[h] = values.pop()
    return {"effet": effet, "kva": sorted({int(r["puissance_kva"]) for r in rows if r["date_effet"] == effet}), "prix": out}


def _get(name: str) -> str:
    req = urllib.request.Request(BASE + name, headers={"User-Agent": "OptiWatt (copie quotidienne)"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return res.read().decode("utf-8")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default="data/offres/tempo.json")
    args = ap.parse_args(argv)
    try:
        data = {**META, **calendar(_get("tempo-historique.csv")), **prices(_get("trve-historique.csv"), date.today().isoformat())}
    except ValueError as err:
        print(f"Source Tempo inexploitable, ancien fichier gardé : {err}", file=sys.stderr)
        return 1
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"Couleurs du {data['debut']} au {data['fin']}, barème du {data['effet']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
