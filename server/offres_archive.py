"""Relevé hebdomadaire des offres d'électricité pour les particuliers (options base et HP/HC).

Source : comparateur d'offres du Médiateur national de l'énergie (energie-info.fr), relevé chaque
semaine par Boncourant et publié sous Licence Ouverte 2.0 :
https://www.data.gouv.fr/datasets/6b01ea35f8ef12cde1145907
Le fichier d'origine contient tous les relevés et tous les réseaux ; on ne garde que le dernier
relevé du réseau Enedis, dans un fichier léger que le site lit sur la branche « donnees »
(.github/workflows/offres.yml).

Format : {"source", "licence", "jeu", "releve": "AAAA-MM-JJ",
  "offres": [{"f": fournisseur, "o": offre, "kva", "opt": "base" | "hchp", "type": type de prix ou null,
              "vert": bool, "abo": €/mois TTC, "base" | "hp" et "hc": €/kWh TTC}],
  "autres": [{"f", "o"}] offres sans prix simple (Tempo, week-end, saisons…), que le relevé source ne chiffre pas,
  "tempo": {kva: abonnement Tempo en €/mois TTC},
  "trv": [{"kva", "opt", "abo", "base" | "hp" et "hc", "effet": date d'effet du barème}]}

Usage : python server/offres_archive.py --out data/offres/particuliers.json [--csv fichier local]
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import sys
import urllib.request
from pathlib import Path

URL = "https://boncourant.fr/data/offres-fourniture-electricite/offres-particuliers.csv"
META = {
    "source": "Comparateur d'offres du Médiateur national de l'énergie (energie-info.fr)",
    "licence": "Licence Ouverte 2.0",
    "jeu": "https://www.data.gouv.fr/datasets/6b01ea35f8ef12cde1145907",
}
OPTIONS = {"base": "base", "hp_hc": "hchp"}
MIN_OFFERS = 50  # en dessous, le fichier source a changé ou est incomplet : on garde l'ancien relevé


def _num(text, low, high):
    """Nombre dans [low, high], ou None (case vide, illisible ou aberrante)."""
    try:
        v = float(text)
    except (TypeError, ValueError):
        return None
    return v if low <= v <= high else None


def _prices(row: dict, prefix: str, opt: str) -> dict | None:
    abo = _num(row.get(f"{prefix}abonnement_mensuel_ttc_eur"), 0, 500)
    keys = ("base",) if opt == "base" else ("hp", "hc")
    kwh = {k: _num(row.get(f"{prefix}prix_kwh_{k}_ttc_eur"), 0.01, 2) for k in keys}
    return None if abo is None or None in kwh.values() else {"abo": abo, **kwh}


def convert(text: str) -> dict:
    """CSV complet -> dernier relevé du réseau Enedis. ValueError s'il n'est pas exploitable."""
    rows = [r for r in csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
            if (r.get("reseau") or "").strip().lower() == "enedis" and r.get("date_releve")]
    if not rows:
        raise ValueError("aucune ligne Enedis dans le fichier source")
    last = max(r["date_releve"] for r in rows)
    offers, trv, others, tempo = {}, {}, set(), {}
    for r in rows:
        opt = OPTIONS.get(r.get("option", ""))
        kva = _num(r.get("puissance_kva"), 1, 36)
        if r["date_releve"] != last or not opt or kva is None:
            continue
        kva = int(kva)
        ref = _prices(r, "trv_", opt)
        if ref:
            trv[(kva, opt)] = {"kva": kva, "opt": opt, **ref, "effet": r.get("trv_grille_date_effet") or None}
        price = _prices(r, "", opt)
        if price:
            o = {"f": r["fournisseur"].strip(), "o": r["offre"].strip(), "kva": kva, "opt": opt,
                 "type": (r.get("type_prix") or "").strip() or None,
                 "vert": (r.get("offre_verte") or "").strip().lower() in ("true", "1"), **price}
            offers[json.dumps(o, sort_keys=True)] = o  # doublons exacts retirés
        else:
            if r["offre"].strip().upper() == "TEMPO":  # prix du kWh : voir tempo_archive.py
                tempo[kva] = _num(r.get("abonnement_mensuel_ttc_eur"), 0, 500)
            others.add((r["fournisseur"].strip(), r["offre"].strip()))
    if len(offers) < MIN_OFFERS:
        raise ValueError(f"{len(offers)} offres seulement au {last}")
    others -= {(o["f"], o["o"]) for o in offers.values()}  # chiffrée dans une autre option ou puissance
    return {**META, "releve": last, "autres": [{"f": f, "o": o} for f, o in sorted(others)],
            "tempo": {str(k): v for k, v in sorted(tempo.items()) if v is not None},
            "offres": sorted(offers.values(), key=lambda o: (o["kva"], o["opt"], o["f"], o["o"], o["abo"])),
            "trv": [trv[k] for k in sorted(trv)]}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default="data/offres/particuliers.json")
    ap.add_argument("--csv", help="fichier déjà téléchargé, au lieu de la source en ligne")
    args = ap.parse_args(argv)
    if args.csv:
        text = Path(args.csv).read_text(encoding="utf-8")
    else:
        req = urllib.request.Request(URL, headers={"User-Agent": "OptiWatt (releve hebdomadaire)"})
        with urllib.request.urlopen(req, timeout=60) as res:
            text = res.read().decode("utf-8")
    try:
        data = convert(text)
    except ValueError as err:
        print(f"Relevé inexploitable, ancien fichier gardé : {err}", file=sys.stderr)
        return 1
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    # Une offre par ligne : les différences d'une semaine à l'autre restent lisibles dans git
    lines = lambda items: "[\n" + ",\n".join(json.dumps(i, ensure_ascii=False) for i in items) + "\n]"
    head = {k: v for k, v in data.items() if k not in ("offres", "trv")}
    out.write_text(json.dumps(head, ensure_ascii=False)[:-1]
                   + f', "offres": {lines(data["offres"])}, "trv": {lines(data["trv"])}}}\n', encoding="utf-8")
    print(f"{len(data['offres'])} lignes d'offres, relevé du {data['releve']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
