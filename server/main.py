"""OptiWatt – relais Python vers https://conso.boris.sh (déployable sur Railway).

Rôle : permettre au site statique (GitHub Pages) d'appeler conso.boris.sh malgré
l'absence d'en-têtes CORS, tout en restant « bon citoyen » vis-à-vis du service :

- seuls GET /api/<type> vers les types Conso API sont relayés ;
- CORS limité aux origines de ALLOWED_ORIGINS ;
- User-Agent identifiant OptiWatt, comme le demande conso.boris.sh ;
- cache mémoire : une même requête (type + paramètres + token) n'est pas renvoyée tant
  que sa réponse, erreur comprise, est en cache ; au plus CACHE_MAX_ENTRIES entrées,
  les plus anciennes étant supprimées en premier ;
- quotas par jour (PRM, IP cliente, relais entier), appels un par un et espacés, pause
  générale en cas de blocage : voir politique.py ; GET /api/budget?pointId= donne le reste du jour ;
- une page de blocage (HTML Cloudflare) est convertie en erreur JSON explicite.

Il sert le déséquilibre du système publié par RTE sur ENTSO-E, avec le prix de règlement
des écarts (GET /api/desequilibre?debut=&fin=, voir reseau.py), avec le même cache mensuel, et sa dernière valeur
(GET /api/desequilibre/dernier, pour l'écran AMOLED de home-center) avec un cache de
DESEQUILIBRE_CACHE_MIN minutes (passé ce délai, elle est renvoyée aussitôt puis rafraîchie en arrière-plan), ainsi que l'intensité carbone du jour lue dans éCO2mix
(GET /api/co2/aujourdhui, voir co2.py) avec un cache de CO2_CACHE_MIN minutes. Ces deux routes sont
les seules ouvertes aux appels sans en-tête Origin (objets connectés) : elles ne servent que des données publiques. Il sert aussi les prix day-ahead France (GET /api/prix_day_ahead?debut=&fin=),
lus sur la plateforme ENTSO-E avec le token ENTSOE_TOKEN (voir marche.py) :
mis en cache par mois, 30 jours pour un mois terminé, 1 heure sinon.

Chaque courbe de charge reçue est ajoutée à l'historique du couple PRM + token, chiffré sur le volume
(voir historique.py) :

- GET /api/historique?pointId= donne les jours enregistrés et la plage que l'API peut fournir ;
- avec &dateDebut=&dateFin=, il donne aussi les mesures de ces jours ;
- DELETE /api/historique?pointId= efface tout.

Ces routes lisent le token dans l'en-tête Authorization et n'appellent jamais conso.boris.sh.

Rien n'est journalisé, et ni PRM ni token n'est écrit sur disque. S'il y a un volume, il contient les compteurs
du jour, sous forme d'empreintes, et les historiques chiffrés. Seule dépendance : `cryptography`, pour ces derniers.
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import threading
import time
from collections import OrderedDict
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import date, datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit

import co2
import historique
import marche
import politique
import reseau

UPSTREAM = os.environ.get("UPSTREAM", "https://conso.boris.sh")
ALLOWED_ORIGINS = {o.strip() for o in os.environ.get(
    "ALLOWED_ORIGINS", "https://elmetayer.github.io,http://localhost:5173,http://localhost:4173").split(",") if o.strip()}
USER_AGENT = os.environ.get("USER_AGENT", "OptiWatt-relay/0.1 (+https://github.com/Elmetayer/conso_electrique)")
CACHE_MAX_ENTRIES = int(os.environ.get("CACHE_MAX_ENTRIES", "1000"))  # ~15 Ko/entrée -> ~15 Mo
TYPES = {
    "index_consommation", "index_production", "consommation_quotidienne", "production_quotidienne",
    "puissance_conso_max_quotidienne", "courbe_de_charge_consommation", "courbe_de_charge_production",
}
ENTSOE_TOKEN = os.environ.get("ENTSOE_TOKEN", "")
MARKET_RATE_LIMIT = int(os.environ.get("MARKET_RATE_LIMIT", "60"))  # mois récupérés auprès d'ENTSO-E par heure et par IP
MARKET_MAX_MONTHS = 37
LIVE_MINUTES = float(os.environ.get("DESEQUILIBRE_CACHE_MIN", "10"))  # cache de /api/desequilibre/dernier
STALE_MAX_HOURS = 24  # au-delà, la dernière valeur connue n'est plus servie
CO2_MINUTES = float(os.environ.get("CO2_CACHE_MIN", "15"))  # cache de /api/co2/aujourdhui
OPEN_PATHS = {"/api/desequilibre/dernier", "/api/co2/aujourdhui"}  # routes ouvertes aux objets connectés (sans Origin)
PATH_RE = re.compile(r"^/api/([a-z_]+)$")

_cache: OrderedDict[str, tuple[float, int, bytes]] = OrderedDict()  # clé -> (expiration, statut, corps), du plus ancien au plus récent
_politique = politique.Politique(os.path.join(politique.STATE_DIR, "compteurs.json") if politique.STATE_DIR else None)
_historique = historique.Historique(os.path.join(politique.STATE_DIR, "historique") if politique.STATE_DIR else None)
_hits: dict[str, list[float]] = {}
_prices: dict[str, tuple[float, list]] = {}  # mois 'AAAA-MM' -> (horodatage, points)
_imbalance: dict[str, tuple[float, list]] = {}  # idem pour le déséquilibre (ENTSO-E)
_live: dict[str, tuple[float, list]] = {}  # "recent" -> (horodatage, points des dernières heures) ; "co2" -> quarts d'heure du jour
_lock = threading.Lock()
_refresh_lock = threading.Lock()  # tenu pendant le téléchargement du dernier déséquilibre : jamais deux en parallèle


def bearer(auth: str) -> str:
    return auth.removeprefix("Bearer ").strip()


def cache_key(api_type: str, query: str, prm: str, auth: str) -> str:
    """Commence par l'empreinte du couple PRM + token, pour pouvoir effacer toutes ses réponses."""
    return f"{historique.pair_id(prm, bearer(auth))}:{hashlib.sha256(f'{api_type}?{query}'.encode()).hexdigest()}"


def erase_history(prm: str, auth: str) -> bool:
    """Efface l'historique du couple, et ses réponses encore en mémoire vive."""
    # Le tour d'appel : une réponse en route ne doit pas recréer l'historique juste après
    with _politique.turn:
        erased = _historique.erase(prm, bearer(auth))
        prefix = historique.pair_id(prm, bearer(auth)) + ":"
        with _lock:
            for k in [k for k in _cache if k.startswith(prefix)]:
                del _cache[k]
    return erased


def cache_store(key: str, status: int, body: bytes, now: float, ttl: float) -> None:
    """Ajoute une réponse, purge les entrées expirées puis applique le plafond."""
    with _lock:
        _cache.pop(key, None)
        _cache[key] = (now + ttl, status, body)
        for k in [k for k, (expires, _, _) in _cache.items() if now >= expires]:
            del _cache[k]
        while len(_cache) > CACHE_MAX_ENTRIES:
            _cache.popitem(last=False)


def cache_get(key: str, now: float) -> tuple[int, bytes] | None:
    with _lock:
        hit = _cache.get(key)
    return hit[1:] if hit and now < hit[0] else None


def allow_request(client: str, now: float | None = None, limit: int | None = None) -> bool:
    """Fenêtre glissante d'une heure par IP cliente (routes ENTSO-E)."""
    now = now or time.time()
    limit = MARKET_RATE_LIMIT if limit is None else limit
    with _lock:
        hits = [t for t in _hits.get(client, []) if now - t < 3600]
        if len(hits) >= limit:
            _hits[client] = hits
            return False
        hits.append(now)
        _hits[client] = hits
        return True


def fetch_upstream(api_type: str, query: str, auth: str) -> tuple[int, bytes]:
    """Un seul appel à conso.boris.sh, sans nouvelle tentative. À n'appeler que par relay()."""
    req = urllib.request.Request(
        f"{UPSTREAM}/api/{api_type}?{query}",
        headers={"Authorization": auth, "Accept": "application/json", "User-Agent": USER_AGENT},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            status, body = res.status, res.read()
        _politique.record(status, False, None, time.time())
        return status, body
    except urllib.error.HTTPError as e:
        body, blocked = e.read(), False
        if body.lstrip()[:1] not in (b"{", b"["):  # page HTML (pare-feu Cloudflare, erreur proxy…)
            blocked = e.code == 403 or b"Attention Required" in body or b"blocked" in body
            message = ("Requête bloquée par le pare-feu de conso.boris.sh (IP du relais bloquée)"
                       if blocked else f"Réponse inattendue de conso.boris.sh (HTTP {e.code})")
            body = json.dumps({"status": e.code, "message": message, "upstream_blocked": blocked}).encode()
        _politique.record(e.code, blocked, e.headers.get("Retry-After"), time.time())
        return e.code, body
    except (OSError, http.client.HTTPException) as e:  # URLError et TimeoutError compris
        _politique.record(502, False, None, time.time())
        return 502, json.dumps({"status": 502, "message": f"conso.boris.sh injoignable ({e})"}).encode()


def relay(api_type: str, query: str, auth: str, client: str) -> tuple[int, bytes, str]:
    """Réponse du cache, sinon de conso.boris.sh si les règles d'appel le permettent (politique.Refus sinon)."""
    prm, debut, fin = politique.parse_query(api_type, query, time.time())
    query = politique.canonical_query(prm, debut, fin)
    key = cache_key(api_type, query, prm, auth)
    hit = cache_get(key, time.time())
    if hit:
        return *hit, "HIT"
    if not _politique.turn.acquire(timeout=politique.QUEUE_TIMEOUT):
        raise politique.Refus(503, "file", "Trop de demandes en attente sur le relais, réessayez dans quelques minutes", 300)
    try:
        hit = cache_get(key, time.time())  # la même demande a pu aboutir pendant l'attente
        if hit:
            return *hit, "HIT"
        _politique.reserve(prm, client, time.time())
        _politique.wait_turn()
        status, body = fetch_upstream(api_type, query, auth)
        if api_type in historique.CURVES and status >= 400 and re.search(rb"no.?data.?found", body, re.I):
            status, body = 200, b'{"grandeur": []}'  # Enedis signale ainsi une période sans mesure
        elif api_type in historique.CURVES and status == 404 and b"sous-ressource" in body:
            # « La sous-ressource demandée n existe pas » : courbe pas (encore) publiée. Ce peut être passager, donc
            # rien n'est enregistré ; le code permet au site de passer à la tranche suivante.
            body = json.dumps({"status": 404, "code": "courbe_absente",
                               "message": "Enedis ne fournit pas de courbe de charge sur cette période"}).encode()
        if status == 200:
            _historique.add(api_type, prm, bearer(auth), debut, fin, body, politique.paris_now(time.time()).date())
        cache_store(key, status, body, time.time(), politique.cache_ttl(status, body, debut, fin))
        return status, body, "MISS"
    finally:
        _politique.turn.release()


def price_ttl(month: str, today: date) -> float:
    """Un mois terminé depuis plus de 2 jours ne change plus : 30 jours de cache, sinon 1 heure."""
    y, m = int(month[:4]), int(month[5:7])
    nxt = date(y + 1, 1, 1) if m == 12 else date(y, m + 1, 1)
    return 30 * 86400 if today >= nxt + timedelta(days=2) else 3600


def get_monthly(store: dict, fetch, prefix: str, debut: date, fin: date, client: str,
                now: float | None = None) -> tuple[list, str]:
    """Séries mensuelles en cache (prix, déséquilibre) assemblées sur [debut, fin[ (heure de Paris)."""
    now = now or time.time()
    today = datetime.fromtimestamp(now).date()
    points, origin = [], "HIT"
    for month in marche.months_between(debut, fin):
        with _lock:
            hit = store.get(month)
        if hit and now - hit[0] < price_ttl(month, today):
            month_points = hit[1]
        else:
            if not allow_request(prefix + client, now, MARKET_RATE_LIMIT):
                raise marche.MarketError(429, "Limite de requêtes atteinte, réessayez plus tard")
            month_points = fetch(month)
            origin = "MISS"
            with _lock:
                store[month] = (now, month_points)
        points.extend(month_points)
    lo, hi = debut.isoformat(), fin.isoformat()
    return [p for p in points if lo <= p[0][:10] < hi], origin


def get_prices(debut: date, fin: date, client: str, now: float | None = None) -> tuple[list, str]:
    """Prix au pas de 15 min sur [debut, fin[ (heure de Paris), via le cache mensuel."""
    return get_monthly(_prices, lambda m: marche.fetch_month(m, ENTSOE_TOKEN), "marche:", debut, fin, client, now)


def get_imbalance(debut: date, fin: date, client: str, now: float | None = None) -> tuple[list, str]:
    """Déséquilibre et prix des écarts sur [debut, fin[ (heure de Paris), via le cache mensuel."""
    return get_monthly(_imbalance, reseau.fetch_month, "reseau:", debut, fin, client, now)


def _refresh_imbalance(now: float) -> list:
    """Télécharge les dernières heures et les garde. À appeler en tenant _refresh_lock."""
    points = reseau.fetch_recent()
    with _lock:
        old = _live.get("recent")
        if not points and old and old[1] and now - old[0] < STALE_MAX_HOURS * 3600:
            return old[1]  # une réponse vide n'efface pas la dernière valeur connue
        _live["recent"] = (now, points)
        return points


def _refresh_in_background(now: float) -> None:
    try:
        _refresh_imbalance(now)
    except Exception:  # ENTSO-E indisponible : on garde la dernière valeur, le prochain appel réessaiera
        pass
    finally:
        _refresh_lock.release()


def get_latest_imbalance(client: str, now: float | None = None) -> tuple[list | None, str, list]:
    """Dernier point [heure de Paris, MW, prix d'écart] du déséquilibre, et moyennes horaires (MW) du jour,
    heure de Paris, None pour les heures sans donnée.

    ENTSO-E met souvent plus de 20 s à répondre, plus que les écrans n'attendent. Au-delà de LIVE_MINUTES, la valeur
    connue est donc renvoyée tout de suite (STALE) et rafraîchie en arrière-plan, un seul téléchargement à la fois.
    L'appel n'attend ENTSO-E que s'il n'y a rien en mémoire, ou rien depuis STALE_MAX_HOURS."""
    now = now or time.time()

    def cached(max_age: float) -> list | None:
        with _lock:
            hit = _live.get("recent")
        return hit[1] if hit and now - hit[0] < max_age else None

    points, origin = cached(LIVE_MINUTES * 60), "HIT"
    if points is None:
        points, origin = cached(STALE_MAX_HOURS * 3600), "STALE"
        if points and _refresh_lock.acquire(blocking=False):
            started = False
            try:
                if allow_request("reseau:" + client, now, MARKET_RATE_LIMIT):
                    threading.Thread(target=_refresh_in_background, args=(now,), daemon=True).start()
                    started = True  # le fil d'exécution rendra le verrou
            finally:
                if not started:
                    _refresh_lock.release()
    if not points and origin == "STALE":  # rien d'utilisable en mémoire
        with _refresh_lock:  # un autre appel a pu faire le travail pendant l'attente
            points, origin = cached(LIVE_MINUTES * 60), "HIT"
            if points is None:
                if not allow_request("reseau:" + client, now, MARKET_RATE_LIMIT):
                    raise marche.MarketError(429, "Limite de requêtes atteinte, réessayez plus tard")
                points, origin = _refresh_imbalance(now), "MISS"
    return (points[-1] if points else None), origin, hourly_today(points, now)


def hourly_today(points: list, now: float) -> list:
    """Points [heure de Paris 'AAAA-MM-JJTHH:MM', valeur, …] -> 24 moyennes horaires du jour (None si absente)."""
    day = marche.utc_to_paris(datetime.fromtimestamp(now, timezone.utc)).strftime("%Y-%m-%d")
    sums, counts = [0.0] * 24, [0] * 24
    for p in points:
        if p[0][:10] == day and p[1] is not None:
            h = int(p[0][11:13])
            sums[h] += p[1]
            counts[h] += 1
    return [round(sums[h] / counts[h]) if counts[h] else None for h in range(24)]


def get_co2_today(client: str, now: float | None = None) -> tuple[dict | None, str]:
    """Intensité carbone du jour (éCO2mix), redemandée à l'ODRE au plus toutes les CO2_MINUTES."""
    now = now or time.time()
    with _lock:
        hit = _live.get("co2")
    if hit and now - hit[0] < CO2_MINUTES * 60 and hit[1] and marche.utc_to_paris(hit[1][-1][0]).date() == \
            marche.utc_to_paris(datetime.fromtimestamp(now, timezone.utc)).date():
        points, origin = hit[1], "HIT"
    else:
        if not allow_request("co2:" + client, now, MARKET_RATE_LIMIT):
            raise marche.MarketError(429, "Limite de requêtes atteinte, réessayez plus tard")
        points, origin = co2.fetch_today(datetime.fromtimestamp(now, timezone.utc)), "MISS"
        with _lock:
            _live["co2"] = (now, points)
    return co2.summary(points, datetime.fromtimestamp(now, timezone.utc)), origin


def parse_range(query: str) -> tuple[date, date]:
    q = parse_qs(query)
    try:
        debut = date.fromisoformat(q["debut"][0])
        fin = date.fromisoformat(q["fin"][0])
    except (KeyError, ValueError) as e:
        raise marche.MarketError(400, "Paramètres 'debut' et 'fin' attendus au format AAAA-MM-JJ") from e
    if fin <= debut:
        raise marche.MarketError(400, "'fin' doit être postérieure à 'debut'")
    if len(marche.months_between(debut, fin)) > MARKET_MAX_MONTHS:
        raise marche.MarketError(400, "Période trop longue (3 ans maximum)")
    return debut, fin


class Handler(BaseHTTPRequestHandler):
    server_version = "OptiWatt-relay"

    def log_message(self, *args):  # pas de journal (les URL contiennent le PRM)
        pass

    def _cors(self) -> dict[str, str] | None:
        origin = self.headers.get("Origin", "")
        if "*" in ALLOWED_ORIGINS or origin in ALLOWED_ORIGINS:
            return {
                "Access-Control-Allow-Origin": origin or "*",
                "Access-Control-Allow-Methods": "GET, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": "Authorization, Accept",
                "Access-Control-Max-Age": "86400",
                "Access-Control-Expose-Headers": "X-OptiWatt-Cache, Retry-After",
                "Vary": "Origin",
            }
        return None

    def _send(self, status: int, body: bytes, headers: dict[str, str] | None = None, cache: str = ""):
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        if cache:
            self.send_header("X-OptiWatt-Cache", cache)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status: int, message: str, headers=None):
        self._send(status, json.dumps({"status": status, "message": message}).encode(), headers)

    def do_OPTIONS(self):
        cors = self._cors()
        if cors is None:
            return self._json(403, "Origine non autorisée")
        self.send_response(204)
        for k, v in cors.items():
            self.send_header(k, v)
        self.end_headers()

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path in ("/", "/healthz"):
            return self._json(200, "OptiWatt relay OK")

        if url.path in OPEN_PATHS and not self.headers.get("Origin"):
            cors = {}  # objet connecté (pas de navigateur, pas d'Origin)
        else:
            cors = self._cors()
            if cors is None:
                return self._json(403, "Origine non autorisée")
        if url.path == "/api/desequilibre/dernier":
            return self._serve_latest_imbalance(cors)
        if url.path == "/api/co2/aujourdhui":
            return self._serve_co2(cors)
        if url.path == "/api/prix_day_ahead":
            return self._serve_prices(url.query, cors)
        if url.path in ("/api/desequilibre", "/api/desequilibre/brut"):
            return self._serve_imbalance(url.path, url.query, cors)
        if url.path == "/api/budget":
            return self._serve_budget(url.query, cors)
        if url.path == "/api/historique":
            return self._serve_history(url.query, cors)
        m = PATH_RE.match(url.path)
        if not m or m.group(1) not in TYPES:
            return self._json(404, "Type de données inconnu", cors)
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return self._json(400, "En-tête 'Authorization' manquant", cors)

        client = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
        try:
            status, body, origin = relay(m.group(1), url.query, auth, client)
        except politique.Refus as e:
            headers = dict(cors)
            if e.retry_after:
                headers["Retry-After"] = str(e.retry_after)
            return self._send(e.status, json.dumps({"status": e.status, "code": e.code, "message": str(e)}).encode(), headers)
        self._send(status, body, cors, cache=origin)


    def do_DELETE(self):
        cors = self._cors()
        if cors is None:
            return self._json(403, "Origine non autorisée")
        url = urlsplit(self.path)
        if url.path != "/api/historique":
            return self._json(404, "Rien à effacer ici", cors)
        prm = parse_qs(url.query).get("pointId", [""])[0]
        auth = self.headers.get("Authorization", "")
        if not re.fullmatch(r"[0-9]{14}", prm) or not auth.startswith("Bearer "):
            return self._json(400, "PRM (14 chiffres) et en-tête 'Authorization' attendus", cors)
        try:
            erased = erase_history(prm, auth)
        except OSError:
            return self._json(500, "L'historique n'a pas pu être effacé, réessayez plus tard", cors)
        self._send(200, json.dumps({"efface": erased}).encode(), cors)


    def _serve_history(self, query: str, cors: dict[str, str]):
        """Jours enregistrés pour le couple (nombre de mesures), ou leurs mesures si une période est donnée."""
        auth = self.headers.get("Authorization", "")
        q = parse_qs(query)
        prm = q.get("pointId", [""])[0]
        if not re.fullmatch(r"[0-9]{14}", prm) or not auth.startswith("Bearer "):
            return self._json(400, "PRM (14 chiffres) et en-tête 'Authorization' attendus", cors)
        period = None
        if "dateDebut" in q or "dateFin" in q:
            try:
                period = [date.fromisoformat(q[k][0]).isoformat() for k in ("dateDebut", "dateFin")]
            except (KeyError, ValueError):
                return self._json(400, "Dates attendues au format AAAA-MM-JJ", cors)
        try:
            days = _historique.days("courbe_de_charge_consommation", prm, bearer(auth))
        except OSError:
            return self._json(500, "L'historique est momentanément illisible, réessayez plus tard", cors)
        if period:
            days = {d: v for d, v in days.items() if period[0] <= d < period[1]}
        paris = politique.paris_now(time.time())
        today = paris.date()
        # La nuit, la veille n'est pas encore publiée : la demander gâcherait un appel
        api_end = today - timedelta(days=1) if paris.hour < historique.PUBLICATION_HOUR else today
        body = {
            "actif": _historique.active,
            # Dates de fin exclues, comme pour conso.boris.sh
            "plage_api": {"debut": (today - timedelta(days=historique.API_MAX_DAYS)).isoformat(), "fin": api_end.isoformat()},
            "jours": {d: v["p"] if period else len(v["p"]) for d, v in days.items()},
            "provisoires": [d for d, v in days.items() if not v["ok"]],  # incomplets : à redemander
        }
        self._send(200, json.dumps(body, separators=(",", ":")).encode(), cors)


    def _serve_budget(self, query: str, cors: dict[str, str]):
        """Appels à conso.boris.sh encore possibles aujourd'hui (aucun appel n'est fait)."""
        prm = parse_qs(query).get("pointId", [""])[0]
        if prm and not re.fullmatch(r"[0-9]{14}", prm):
            return self._json(400, "Le PRM (pointId) compte 14 chiffres", cors)
        client = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
        self._send(200, json.dumps(_politique.budget(prm or None, client, time.time())).encode(), cors)


    def _serve_prices(self, query: str, cors: dict[str, str]):
        if not ENTSOE_TOKEN:
            return self._json(503, "Les prix de marché ne sont pas configurés sur ce relais (ENTSOE_TOKEN)", cors)
        client = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
        try:
            debut, fin = parse_range(query)
            points, origin = get_prices(debut, fin, client)
        except marche.MarketError as e:
            return self._json(e.status, str(e), cors)
        body = {
            "source": "ENTSO-E Transparency Platform",
            "zone": "FR",
            "unite": "EUR/MWh",
            "pas": 15,
            "horodatage": "début d'intervalle, heure de Paris",
        "colonnes": ["heure", "prix (EUR/MWh)", "consommation France (MW)"],
            "points": points,
        }
        self._send(200, json.dumps(body, separators=(",", ":")).encode(), cors, cache=origin)


    def _serve_imbalance(self, path: str, query: str, cors: dict[str, str]):
        if not reseau.configured():
            return self._json(503, "Le déséquilibre n'est pas configuré sur ce relais (ENTSOE_TOKEN)", cors)
        client = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
        try:
            if path.endswith("/brut"):  # XML ENTSO-E brut d'une journée, pour vérifier la lecture
                if not allow_request("reseau:" + client, limit=MARKET_RATE_LIMIT):
                    raise marche.MarketError(429, "Limite de requêtes atteinte, réessayez plus tard")
                day = date.fromisoformat(parse_qs(query).get("jour", [""])[0]).isoformat()
                return self._send(200, json.dumps(reseau.fetch_raw(day), ensure_ascii=False).encode()[:200_000], cors)
            debut, fin = parse_range(query)
            points, origin = get_imbalance(debut, fin, client)
        except ValueError:
            return self._json(400, "Paramètre 'jour' attendu au format AAAA-MM-JJ", cors)
        except marche.MarketError as e:
            return self._json(e.status, str(e), cors)
        body = {
            "source": "ENTSO-E Transparency Platform (RTE) : Total Imbalance Volumes 17.1.H et Imbalance Prices 17.1.G",
            "zone": "FR",
            "colonnes": ["heure", "déséquilibre (MW)", "prix de règlement des écarts (EUR/MWh)"],
            "unite": "MW",
            "convention": "positif = système excédentaire, négatif = système déficitaire",
            "horodatage": "début d'intervalle, heure de Paris",
            "points": points,
        }
        self._send(200, json.dumps(body, separators=(",", ":")).encode(), cors, cache=origin)


    def _serve_latest_imbalance(self, cors: dict[str, str]):
        if not reseau.configured():
            return self._json(503, "Le déséquilibre n'est pas configuré sur ce relais (ENTSOE_TOKEN)", cors)
        client = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
        try:
            point, origin, hours = get_latest_imbalance(client)
        except marche.MarketError as e:
            return self._json(e.status, str(e), cors)
        if point is None:
            return self._json(404, "Aucune valeur de déséquilibre publiée ces 24 dernières heures", cors)
        age = (marche.utc_to_paris(datetime.now(timezone.utc)) - datetime.fromisoformat(point[0])).total_seconds()
        body = {"heure": point[0], "mw": point[1], "prix_ecart": point[2] if len(point) > 2 else None, "age_min": max(0, int(age // 60)), "heures": hours, "unite": "MW",
                "convention": "positif = système excédentaire, négatif = système déficitaire"}
        self._send(200, json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), cors, cache=origin)


    def _serve_co2(self, cors: dict[str, str]):
        client = (self.headers.get("X-Forwarded-For") or self.client_address[0]).split(",")[0].strip()
        try:
            body, origin = get_co2_today(client)
        except marche.MarketError as e:
            return self._json(e.status, str(e), cors)
        if body is None:
            return self._json(404, "Aucune intensité carbone publiée depuis minuit", cors)
        body["source"] = "RTE éCO2mix temps réel (ODRE eco2mix-national-tr), mesure sans prévision"
        self._send(200, json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), cors, cache=origin)


def main():
    port = int(os.environ.get("PORT", "8787"))
    print(f"OptiWatt relay sur le port {port} — origines autorisées : {', '.join(sorted(ALLOWED_ORIGINS))}"
          f" — prix ENTSO-E : {'activés' if ENTSOE_TOKEN else 'non configurés'}"
          f" — compteurs : {'enregistrés' if politique.STATE_DIR else 'en mémoire seulement'}"
          f" — historique : {'chiffré sur le volume' if _historique.active else 'désactivé (volume ou cryptography absent)'}"
          f" — déséquilibre (ENTSO-E) : {'activé' if reseau.configured() else 'non configuré'}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
