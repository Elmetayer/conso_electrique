"""Historique des courbes de charge, gardé sur le volume du relais et protégé par le couple PRM + token.

Chaque réponse de conso.boris.sh est rangée par jour dans un fichier par couple (PRM, token) :

- le nom du fichier est une empreinte du couple ;
- le contenu est chiffré (Fernet : AES-128 et HMAC-SHA256) avec une clé tirée du même couple, jamais écrite.

Sans le couple, on ne peut donc ni retrouver ni lire un historique, même avec un accès au volume. Un couple
inconnu et un couple faux donnent la même réponse : un historique vide. Un fichier n'est créé qu'après une
réponse valable de conso.boris.sh, donc pour un token qui a vraiment accès au PRM.

Contrepartie : un nouveau token ouvre un nouvel historique, et l'ancien n'est plus lisible qu'avec l'ancien token.

Sans volume (STATE_DIR) ou sans la bibliothèque `cryptography`, l'historique est désactivé et le relais
fonctionne comme avant.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import zlib
from datetime import date, datetime, timedelta

try:
    from cryptography.fernet import Fernet, InvalidToken
except ImportError:  # relais lancé sur un poste sans les dépendances
    Fernet = InvalidToken = None

CURVES = ("courbe_de_charge_consommation", "courbe_de_charge_production")
SETTLED_DAYS = 3  # au-delà, un jour incomplet le restera (même règle que web/src/days.js)
API_MAX_DAYS = int(os.environ.get("API_MAX_DAYS", "730"))  # profondeur supposée de la courbe de charge chez Enedis

PUBLICATION_HOUR = int(os.environ.get("PUBLICATION_HOUR", "6"))  # avant (heure de Paris), la veille n'est pas proposée


def _digest(use: bytes, prm: str, token: str) -> bytes:
    return hashlib.blake2b(f"{prm}|{token}".encode(), person=use, digest_size=32).digest()


def pair_id(prm: str, token: str) -> str:
    """Empreinte du couple. Elle ne permet pas de retrouver la clé de chiffrement."""
    return _digest(b"optiwatt-nom", prm, token).hex()


def split_days(body: bytes, debut: date, fin: date) -> dict[str, list]:
    """Mesures d'une réponse rangées par jour de [debut, fin[ : { 'AAAA-MM-JJ': [[minute de fin, W], …] }.

    L'horodatage est la fin de l'intervalle : la dernière mesure d'un jour est à la minute 1440.
    Lève ValueError si la réponse n'a pas la forme attendue.
    """
    days: dict[str, list] = {(debut + timedelta(days=i)).isoformat(): [] for i in range((fin - debut).days)}
    try:
        grandeur = json.loads(body)["grandeur"]
        for p in grandeur[0]["points"] if grandeur else []:
            if p.get("v") is None:
                continue
            t = datetime.fromisoformat(p["d"]).replace(tzinfo=None)
            day = (t - timedelta(minutes=1)).date()
            if day.isoformat() in days:
                minute = int((t - datetime.combine(day, datetime.min.time())).total_seconds() // 60)
                v = float(p["v"])
                days[day.isoformat()].append([minute, int(v) if v.is_integer() else v])
    except (KeyError, IndexError, TypeError, AttributeError, OverflowError) as e:
        raise ValueError("Réponse inattendue") from e
    for points in days.values():
        points.sort()
    return days


def is_final(day: str, points: list, today: date) -> bool:
    """Faux si le jour doit être redemandé : récent, et incomplet."""
    if date.fromisoformat(day) <= today - timedelta(days=SETTLED_DAYS):
        return True
    if len(points) < 2 or points[-1][0] != 1440:
        return False
    steps = sorted(b[0] - a[0] for a, b in zip(points, points[1:]))
    step = steps[len(steps) // 2] or 30
    return len(points) >= 0.9 * 1440 / step  # 0,9 : 23 heures le jour du passage à l'heure d'été


class Historique:
    """Contenu d'un fichier : { type: { 'AAAA-MM-JJ': {"p": [[minute, W], …], "ok": définitif ou non} } }."""

    def __init__(self, folder: str | None):
        self._folder = folder if folder and Fernet else None
        self._lock = threading.Lock()

    @property
    def active(self) -> bool:
        return self._folder is not None

    def _path(self, prm: str, token: str) -> str:
        return os.path.join(self._folder, pair_id(prm, token))

    @staticmethod
    def _fernet(prm: str, token: str) -> Fernet:
        return Fernet(base64.urlsafe_b64encode(_digest(b"optiwatt-cle", prm, token)))

    def _read(self, prm: str, token: str) -> dict:
        """Lève OSError si le fichier existe mais ne peut pas être lu."""
        try:
            with open(self._path(prm, token), "rb") as f:
                return json.loads(zlib.decompress(self._fernet(prm, token).decrypt(f.read())))
        except FileNotFoundError:
            return {}
        except (InvalidToken, zlib.error, ValueError) as e:
            print(f"Historique abîmé, ignoré ({type(e).__name__})", flush=True)
            return {}

    def add(self, api_type: str, prm: str, token: str, debut: date, fin: date, body: bytes, today: date) -> bool:
        """Enregistre une réponse. Un échec ne doit pas priver le visiteur de ses mesures : il renvoie False."""
        if not self.active or api_type not in CURVES:
            return False
        try:
            fresh = split_days(body, debut, fin)
            with self._lock:
                content = self._read(prm, token)
                days = content.setdefault(api_type, {})
                for day, points in fresh.items():
                    final = is_final(day, points, today)
                    # Une réponse plus pauvre n'efface pas des mesures déjà enregistrées
                    if (points or final) and len(points) >= len(days.get(day, {"p": []})["p"]):
                        days[day] = {"p": points, "ok": final}
                content[api_type] = dict(sorted(days.items()))
                os.makedirs(self._folder, mode=0o700, exist_ok=True)
                path = self._path(prm, token)
                with open(path + ".tmp", "wb") as f:
                    f.write(self._fernet(prm, token).encrypt(zlib.compress(json.dumps(content, separators=(",", ":")).encode())))
                os.replace(path + ".tmp", path)
            return True
        except (OSError, ValueError) as e:
            print(f"Historique non enregistré ({type(e).__name__})", flush=True)
            return False

    def days(self, api_type: str, prm: str, token: str) -> dict[str, dict]:
        if not self.active:
            return {}
        with self._lock:
            return self._read(prm, token).get(api_type, {})

    def erase(self, prm: str, token: str) -> bool:
        """Supprime l'historique du couple. Faux s'il n'y en avait pas."""
        if not self.active:
            return False
        with self._lock:
            try:
                os.remove(self._path(prm, token))
                return True
            except FileNotFoundError:
                return False
