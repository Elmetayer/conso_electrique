"""Noms des fournisseurs d'offres d'électricité à prix dynamique, selon le Médiateur national de l'énergie.

Le Médiateur tient ces offres à part de son comparateur : elles ne sont donc pas dans le relevé des offres
(offres_archive.py). Sa fiche pratique les cite, avec un lien vers chaque fournisseur, mais sans prix. On n'en
copie que les noms et les liens, une fois par semaine, dans un fichier que le site lit sur la branche
« donnees » (.github/workflows/offres.yml).

Format : {"source", "url", "maj": date de mise à jour de la fiche ou null, "lu": date de lecture,
  "fournisseurs": [{"nom", "site"}]}

Si la fiche change de forme (aucun nom, ou un nombre de liens différent du nombre annoncé dans le texte), rien
n'est écrit et la tâche échoue : l'ancienne liste reste en ligne et il faut relire la fiche.

Usage : python server/dynamiques_archive.py --out data/offres/dynamiques.json
"""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
import urllib.request
from datetime import date
from pathlib import Path

URL = "https://www.energie-info.fr/fiche_pratique/quest-ce-quune-offre-a-tarification-dynamique/"
COUNTS = {"un": 1, "deux": 2, "trois": 3, "quatre": 4, "cinq": 5, "six": 6, "sept": 7, "huit": 8, "neuf": 9, "dix": 10,
          "onze": 11, "douze": 12}


def _text(fragment: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", fragment))).strip()


def parse(page: str) -> dict:
    """Fiche HTML -> fournisseurs et date de mise à jour. ValueError si elle n'est plus lisible."""
    found = {}
    for href, label in re.findall(r'<a\b[^>]*\bhref="(https://[^"]+)"[^>]*>(.*?)</a>', page, re.S):
        m = re.fullmatch(r"(?:l.)?offre du fournisseur (.{2,40})", _text(label), re.I)
        if m:
            found.setdefault(m[1].strip().upper(), {"nom": m[1].strip(), "site": html.unescape(href)})
    if not found:
        raise ValueError("aucun lien « offre du fournisseur … » dans la fiche")
    said = re.search(r"(\w+) fournisseurs? proposent? des offres à tarification dynamique", _text(page), re.I)
    count = COUNTS.get(said[1].lower()) or (int(said[1]) if said[1].isdigit() else None) if said else None
    if count and count != len(found):
        raise ValueError(f"{count} fournisseurs annoncés dans le texte, {len(found)} liens trouvés")
    maj = re.search(r'(?:article:modified_time"\s+content="|"dateModified":")(\d{4}-\d{2}-\d{2})', page)
    return {"maj": maj[1] if maj else None, "fournisseurs": sorted(found.values(), key=lambda f: f["nom"].upper())}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default="data/offres/dynamiques.json")
    args = ap.parse_args(argv)
    req = urllib.request.Request(URL, headers={"User-Agent": "OptiWatt (copie hebdomadaire)"})
    with urllib.request.urlopen(req, timeout=60) as res:
        page = res.read().decode("utf-8")
    try:
        data = {"source": "Médiateur national de l'énergie (energie-info.fr)", "url": URL,
                "lu": date.today().isoformat(), **parse(page)}
    except ValueError as err:
        print(f"Fiche illisible, ancienne liste gardée : {err}", file=sys.stderr)
        return 1
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print("Fournisseurs :", ", ".join(f["nom"] for f in data["fournisseurs"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
