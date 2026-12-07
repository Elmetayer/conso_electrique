"""Archive quotidienne du signal Ecowatt (RTE, API Ecowatt v5).

RTE ne publie que le signal du jour et des jours suivants : ce script, lancé plusieurs fois
par jour par GitHub Actions (.github/workflows/ecowatt.yml), fusionne la publication du moment
dans des fichiers mensuels ecowatt/AAAA-MM.json de la branche « donnees ». La valeur d'un jour
est réécrite tant qu'il est publié ; une fois passé, sa dernière version reste.

Format d'un fichier mensuel :
  {"source": "RTE - Ecowatt v5", "jours": {"2026-11-30": {"d": 1, "h": [1, 1, …], "maj": "…"}}}
  d = signal du jour, h = signal par heure locale (index = heure, 23 ou 25 valeurs aux
  changements d'heure) ; 0 = vert avec production décarbonée, 1 = vert, 2 = orange, 3 = rouge.

Usage : RTE_ECOWATT_ID=… RTE_ECOWATT_SECRET=… python server/ecowatt_archive.py --out data/ecowatt
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from rte import RteClient  # noqa: E402

SOURCE = "RTE - Ecowatt v5"


def parse_signals(payload: dict, fetched_at: str) -> dict[str, dict]:
    """Réponse de l'API -> {"AAAA-MM-JJ": {"d", "h", "maj"}}."""
    days = {}
    for sig in payload.get("signals", []):
        day = str(sig.get("jour", ""))[:10]
        if len(day) != 10:
            continue
        values = sorted(sig.get("values", []), key=lambda v: v.get("pas", 0))
        days[day] = {
            "d": sig.get("dvalue"),
            "h": [v.get("hvalue") for v in values],
            "maj": sig.get("GenerationFichier") or fetched_at,
        }
    return days


def merge(out_dir: Path, days: dict[str, dict]) -> list[Path]:
    """Fusionne dans les fichiers mensuels ; renvoie les fichiers modifiés."""
    changed = []
    by_month: dict[str, dict] = {}
    for day, val in days.items():
        by_month.setdefault(day[:7], {})[day] = val
    out_dir.mkdir(parents=True, exist_ok=True)
    for month, vals in sorted(by_month.items()):
        path = out_dir / f"{month}.json"
        data = json.loads(path.read_text()) if path.exists() else {"source": SOURCE, "jours": {}}
        before = json.dumps(data, sort_keys=True)
        data["jours"].update(vals)
        data["jours"] = dict(sorted(data["jours"].items()))
        if json.dumps(data, sort_keys=True) != before:
            path.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
            changed.append(path)
    return changed


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default="data/ecowatt", help="dossier des fichiers mensuels")
    args = ap.parse_args(argv)
    client = RteClient(os.environ.get("RTE_ECOWATT_ID", ""), os.environ.get("RTE_ECOWATT_SECRET", ""))
    payload = client.get("ecowatt/v5/signals")
    days = parse_signals(payload, datetime.now(timezone.utc).isoformat(timespec="seconds"))
    if not days:
        print("Aucun signal dans la réponse RTE", file=sys.stderr)
        return 1
    changed = merge(Path(args.out), days)
    print(f"{len(days)} jours reçus ({min(days)} → {max(days)}), {len(changed)} fichier(s) modifié(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
