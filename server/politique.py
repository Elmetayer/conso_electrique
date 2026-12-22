"""Règles d'appel à conso.boris.sh, d'après https://conso.boris.sh/blocage-ip/.

Tous les visiteurs passent par l'unique IP du relais : un seul abus la ferait bloquer, sans
déblocage possible. Avant chaque appel réel, le relais vérifie donc :

- la pause : après un blocage ou un 429 de conso.boris.sh, plus aucun appel pendant un moment ;
- le quota du PRM : PRM_DAILY_LIMIT appels par jour, erreurs et nouvelles tentatives comprises ;
- le quota de l'IP cliente et le plafond de tout le relais, par jour également ;
- le rythme : un seul appel à la fois, espacés d'au moins MIN_INTERVAL secondes.

Les compteurs sont en mémoire et repartent à zéro à minuit (heure de Paris) ou au redémarrage.
Le PRM et l'IP n'y figurent que sous forme d'empreintes à clé aléatoire.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import secrets
import threading
import time
from datetime import date, datetime, timedelta, timezone
from urllib.parse import parse_qs, urlencode

import marche

PRM_DAILY_LIMIT = int(os.environ.get("PRM_DAILY_LIMIT", "3"))
IP_DAILY_LIMIT = int(os.environ.get("IP_DAILY_LIMIT", "12"))
GLOBAL_DAILY_LIMIT = int(os.environ.get("GLOBAL_DAILY_LIMIT", "100"))
MIN_INTERVAL = float(os.environ.get("MIN_INTERVAL", "2"))  # secondes entre deux appels
BLOCK_PAUSE_HOURS = float(os.environ.get("BLOCK_PAUSE_HOURS", "24"))
THROTTLE_PAUSE = 3600  # pause après un 429 sans en-tête Retry-After, en secondes
CACHE_DAYS = float(os.environ.get("CACHE_DAYS", "7"))  # réponse complète : elle ne change plus
RETRY_HOURS = float(os.environ.get("RETRY_HOURS", "4"))  # jours manquants, ou requête refusée (4xx)
SERVER_ERROR_TTL = 3600  # panne Enedis ou conso.boris.sh (5xx), en secondes
QUEUE_TIMEOUT = 60  # attente maximale de son tour, en secondes
CURVE_MAX_DAYS = 7  # limite Enedis pour les courbes de charge


class Refus(Exception):
    """Appel refusé par le relais, sans contacter conso.boris.sh."""

    def __init__(self, status: int, code: str, message: str, retry_after: float | None = None):
        super().__init__(message)
        self.status, self.code = status, code
        self.retry_after = None if retry_after is None else max(1, math.ceil(retry_after))


def paris_now(now: float) -> datetime:
    return marche.utc_to_paris(datetime.fromtimestamp(now, timezone.utc))


def parse_query(api_type: str, query: str, now: float) -> tuple[str, date, date]:
    """Valide les paramètres : une requête vouée à l'échec ne doit pas partir. Renvoie (PRM, début, fin)."""
    q = parse_qs(query, keep_blank_values=True)
    if set(q) != {"pointId", "dateDebut", "dateFin"} or any(len(v) != 1 for v in q.values()):
        raise Refus(400, "parametres", "Paramètres attendus : pointId, dateDebut et dateFin")
    prm = q["pointId"][0]
    if not re.fullmatch(r"[0-9]{14}", prm):
        raise Refus(400, "parametres", "Le PRM (pointId) compte 14 chiffres")
    try:
        debut, fin = (date.fromisoformat(q[k][0]) for k in ("dateDebut", "dateFin"))
    except ValueError as e:
        raise Refus(400, "parametres", "Dates attendues au format AAAA-MM-JJ") from e
    if fin <= debut:
        raise Refus(400, "parametres", "'dateFin' doit être postérieure à 'dateDebut'")
    # Un jour de marge : il peut déjà être demain dans le fuseau du visiteur
    if fin > paris_now(now).date() + timedelta(days=1):
        raise Refus(400, "parametres", "'dateFin' est dans le futur")
    if api_type.startswith("courbe_de_charge") and (fin - debut).days > CURVE_MAX_DAYS:
        raise Refus(400, "parametres", f"La courbe de charge est limitée à {CURVE_MAX_DAYS} jours par requête")
    return prm, debut, fin


def canonical_query(prm: str, debut: date, fin: date) -> str:
    """Même demande = même texte, quels que soient l'ordre et l'encodage des paramètres."""
    return urlencode({"pointId": prm, "dateDebut": debut.isoformat(), "dateFin": fin.isoformat()})


def is_complete(body: bytes, debut: date, fin: date) -> bool:
    """Vrai si chaque jour de [debut, fin[ a au moins une mesure, et le dernier jusqu'à son terme.

    Dans une courbe de charge, l'horodatage est la fin de l'intervalle : la dernière mesure d'un
    jour porte la date du lendemain à 00:00.
    """
    try:
        points = json.loads(body)["grandeur"][0]["points"]
        stamps = [datetime.fromisoformat(p["d"]) for p in points if p.get("v") is not None]
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        return False
    if any(t.time() != datetime.min.time() for t in stamps):  # courbe de charge
        if datetime.combine(fin, datetime.min.time()) not in {t.replace(tzinfo=None) for t in stamps}:
            return False
        stamps = [t - timedelta(minutes=1) for t in stamps]
    days = {t.date() for t in stamps}
    return all(debut + timedelta(days=i) in days for i in range((fin - debut).days))


def cache_ttl(status: int, body: bytes, debut: date, fin: date) -> float:
    """Durée de conservation d'une réponse, en secondes. Les erreurs aussi sont gardées : pas de relance en boucle."""
    if status == 200:
        return CACHE_DAYS * 86400 if is_complete(body, debut, fin) else RETRY_HOURS * 3600
    return SERVER_ERROR_TTL if status >= 500 else RETRY_HOURS * 3600


class Politique:
    def __init__(self):
        self._salt = secrets.token_bytes(16)
        self._lock = threading.Lock()
        self._day: date | None = None
        self._counts: dict[str, int] = {}
        self._paused_until = 0.0
        self._last_call = float("-inf")
        self.turn = threading.Lock()  # tenu pendant tout l'appel : jamais deux appels en parallèle

    def _key(self, kind: str, value: str) -> str:
        return hashlib.blake2b(f"{kind}|{value}".encode(), key=self._salt, digest_size=16).hexdigest()

    def reserve(self, prm: str, client: str, now: float) -> None:
        """Compte un appel, ou lève Refus sans rien compter."""
        paris = paris_now(now)
        midnight = datetime.combine(paris.date() + timedelta(days=1), datetime.min.time())
        wait = (midnight - paris).total_seconds()
        limits = [
            (self._key("prm", prm), PRM_DAILY_LIMIT, "quota_prm",
             f"Quota du jour atteint pour ce PRM ({PRM_DAILY_LIMIT} appels à conso.boris.sh), réessayez demain"),
            (self._key("ip", client), IP_DAILY_LIMIT, "quota_ip",
             f"Quota du jour atteint pour votre connexion ({IP_DAILY_LIMIT} appels à conso.boris.sh), réessayez demain"),
            ("total", GLOBAL_DAILY_LIMIT, "quota_relais",
             "Le relais a atteint son quota du jour auprès de conso.boris.sh, réessayez demain"),
        ]
        with self._lock:
            if now < self._paused_until:
                raise Refus(503, "pause", "Appels à conso.boris.sh suspendus par précaution, après un refus de sa part",
                            self._paused_until - now)
            if self._day != paris.date():
                self._day, self._counts = paris.date(), {}
            for key, limit, code, message in limits:
                if self._counts.get(key, 0) >= limit:
                    raise Refus(429, code, message, wait)
            for key, *_ in limits:
                self._counts[key] = self._counts.get(key, 0) + 1

    def wait_turn(self) -> None:
        """Espace les appels. À appeler en tenant `turn`."""
        delay = self._last_call + MIN_INTERVAL - time.monotonic()
        if delay > 0:
            time.sleep(delay)

    def record(self, status: int, blocked: bool, retry_after: str | None, now: float) -> None:
        """Après un appel : note l'heure, et suspend tout si conso.boris.sh bloque ou demande de ralentir."""
        self._last_call = time.monotonic()
        if blocked:
            pause = BLOCK_PAUSE_HOURS * 3600
        elif status == 429:
            pause = max(THROTTLE_PAUSE, int(retry_after)) if (retry_after or "").isdecimal() else THROTTLE_PAUSE
        else:
            return
        with self._lock:
            self._paused_until = max(self._paused_until, now + pause)
