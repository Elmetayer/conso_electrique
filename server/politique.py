"""Règles d'appel à conso.boris.sh, d'après https://conso.boris.sh/blocage-ip/.

Tous les visiteurs passent par l'unique IP du relais : un seul abus la ferait bloquer, sans
déblocage possible. Avant chaque appel réel, le relais vérifie donc :

- la pause : après un blocage ou un 429 de conso.boris.sh, plus aucun appel pendant un moment ;
- le quota du PRM : PRM_DAILY_LIMIT appels par jour, erreurs et nouvelles tentatives comprises ;
- le quota de l'IP cliente et le plafond de tout le relais, par jour également ;
- le rythme : un seul appel à la fois, espacés d'au moins MIN_INTERVAL secondes.

Les compteurs repartent à zéro à minuit (heure de Paris). S'il y a un volume Railway (ou STATE_DIR),
ils y sont enregistrés pour survivre aux redémarrages ; sinon ils restent en mémoire.
Le PRM et l'IP n'y figurent que sous forme d'empreintes, avec une clé aléatoire renouvelée chaque jour.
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
STATE_DIR = os.environ.get("STATE_DIR") or os.environ.get("RAILWAY_VOLUME_MOUNT_PATH", "")  # fourni par Railway
CURVE_MAX_DAYS = 7  # limite Enedis pour les courbes de charge


class Refus(Exception):
    """Appel refusé par le relais, sans contacter conso.boris.sh."""

    def __init__(self, status: int, code: str, message: str, retry_after: float | None = None):
        super().__init__(message)
        self.status, self.code = status, code
        self.retry_after = None if retry_after is None else max(1, math.ceil(retry_after))


def paris_now(now: float) -> datetime:
    return marche.utc_to_paris(datetime.fromtimestamp(now, timezone.utc))


def seconds_to_midnight(paris: datetime) -> float:
    return (datetime.combine(paris.date() + timedelta(days=1), datetime.min.time()) - paris).total_seconds()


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
    def __init__(self, state_file: str | None = None):
        self._file = state_file
        self._lock = threading.Lock()
        self._day: date | None = None
        self._salt = secrets.token_bytes(16)
        self._counts: dict[str, int] = {}
        self._paused_until = 0.0
        self._last_call = float("-inf")
        self.turn = threading.Lock()  # tenu pendant tout l'appel : jamais deux appels en parallèle
        self._load()

    def _load(self) -> None:
        if not self._file:
            return
        try:
            with open(self._file, encoding="utf-8") as f:
                state = json.load(f)
            loaded = (date.fromisoformat(state["jour"]), bytes.fromhex(state["cle"]),
                      {str(k): int(v) for k, v in state["compteurs"].items()}, float(state["pause"]))
        except FileNotFoundError:
            return
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
            print(f"Compteurs illisibles, remis à zéro ({type(e).__name__})", flush=True)
            return
        self._day, self._salt, self._counts, self._paused_until = loaded

    def _save(self) -> None:
        """Écrit les compteurs, d'un bloc : un arrêt en cours d'écriture ne les abîme pas."""
        if not self._file or self._day is None:
            return
        state = {"jour": self._day.isoformat(), "cle": self._salt.hex(),
                 "compteurs": self._counts, "pause": self._paused_until}
        try:
            with open(self._file + ".tmp", "w", encoding="utf-8") as f:
                json.dump(state, f)
            os.replace(self._file + ".tmp", self._file)
        except OSError as e:  # le relais continue avec ses compteurs en mémoire
            print(f"Compteurs non enregistrés ({type(e).__name__})", flush=True)

    def _key(self, kind: str, value: str) -> str:
        return hashlib.blake2b(f"{kind}|{value}".encode(), key=self._salt, digest_size=16).hexdigest()

    def _roll(self, today: date) -> None:
        """Nouveau jour : compteurs à zéro, et nouvelle clé pour ne pas relier un PRM d'un jour à l'autre."""
        if self._day != today:
            self._day, self._counts, self._salt = today, {}, secrets.token_bytes(16)

    def reserve(self, prm: str, client: str, now: float) -> None:
        """Compte un appel, ou lève Refus sans rien compter."""
        paris = paris_now(now)
        with self._lock:
            if now < self._paused_until:
                raise Refus(503, "pause", "Appels à conso.boris.sh suspendus par précaution, après un refus de sa part",
                            self._paused_until - now)
            self._roll(paris.date())
            limits = [
                (self._key("prm", prm), PRM_DAILY_LIMIT, "quota_prm",
                 f"Quota du jour atteint pour ce PRM ({PRM_DAILY_LIMIT} appels à conso.boris.sh), réessayez demain"),
                (self._key("ip", client), IP_DAILY_LIMIT, "quota_ip",
                 f"Quota du jour atteint pour votre connexion ({IP_DAILY_LIMIT} appels à conso.boris.sh), réessayez demain"),
                ("total", GLOBAL_DAILY_LIMIT, "quota_relais",
                 "Le relais a atteint son quota du jour auprès de conso.boris.sh, réessayez demain"),
            ]
            for key, limit, code, message in limits:
                if self._counts.get(key, 0) >= limit:
                    raise Refus(429, code, message, seconds_to_midnight(paris))
            for key, *_ in limits:
                self._counts[key] = self._counts.get(key, 0) + 1
            self._save()

    def budget(self, prm: str | None, client: str, now: float) -> dict:
        """Appels encore possibles aujourd'hui, sans rien compter. `possible` tient compte de tous les quotas."""
        paris = paris_now(now)
        with self._lock:
            self._roll(paris.date())

            def quota(key: str, limit: int) -> dict:
                return {"restant": max(0, limit - self._counts.get(key, 0)), "limite": limit}

            out = {"relais": quota("total", GLOBAL_DAILY_LIMIT), "visiteur": quota(self._key("ip", client), IP_DAILY_LIMIT)}
            if prm:
                out["prm"] = quota(self._key("prm", prm), PRM_DAILY_LIMIT)
            pause = max(0, math.ceil(self._paused_until - now))
        possible = 0 if pause else min(PRM_DAILY_LIMIT, *(q["restant"] for q in out.values()))
        return {**out, "possible": possible, "pause_s": pause, "remise_a_zero_s": math.ceil(seconds_to_midnight(paris))}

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
            self._save()
