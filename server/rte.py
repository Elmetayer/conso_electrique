"""Accès aux API du portail RTE data (OAuth2 « client credentials »).

Chaque application créée sur le portail RTE a un identifiant et un secret ; le jeton d'accès
s'obtient sur /token/oauth/ avec l'en-tête « Authorization: Basic base64(id:secret) » et reste
valable environ deux heures. Bibliothèque standard uniquement.
"""

from __future__ import annotations

import base64
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

RTE_BASE = os.environ.get("RTE_BASE_URL", "https://digital.iservices.rte-france.com")
UA = {"User-Agent": "OptiWatt (+https://github.com/Elmetayer/conso_electrique)"}


class RteError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class RteClient:
    def __init__(self, client_id: str, client_secret: str, timeout: int = 60):
        if not client_id or not client_secret:
            raise RteError(503, "Identifiants RTE manquants")
        self._basic = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
        self._token: str | None = None
        self._expires = 0.0
        self.timeout = timeout

    def token(self) -> str:
        if self._token and time.time() < self._expires - 60:
            return self._token
        req = urllib.request.Request(f"{RTE_BASE}/token/oauth/", data=b"", method="POST",
                                     headers={**UA, "Authorization": f"Basic {self._basic}",
                                              "Content-Type": "application/x-www-form-urlencoded"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                body = json.loads(res.read())
        except urllib.error.HTTPError as e:
            raise RteError(502, f"RTE : identifiants refusés (HTTP {e.code})") from e
        except (urllib.error.URLError, TimeoutError) as e:
            raise RteError(502, f"RTE injoignable ({e})") from e
        self._token = body["access_token"]
        self._expires = time.time() + float(body.get("expires_in", 3600))
        return self._token

    def get(self, path: str, params: dict | None = None) -> dict:
        url = f"{RTE_BASE}/open_api/{path.lstrip('/')}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        for attempt in (1, 2):
            req = urllib.request.Request(url, headers={**UA, "Authorization": f"Bearer {self.token()}",
                                                       "Accept": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    return json.loads(res.read() or b"{}")
            except urllib.error.HTTPError as e:
                if e.code == 401 and attempt == 1:
                    self._token = None  # jeton expiré : on en redemande un
                    continue
                if e.code == 429:
                    raise RteError(503, "RTE limite le nombre d'appels, réessayez plus tard") from e
                detail = e.read()[:300].decode(errors="replace")
                raise RteError(502, f"RTE : erreur HTTP {e.code} ({detail})") from e
            except (urllib.error.URLError, TimeoutError) as e:
                raise RteError(502, f"RTE injoignable ({e})") from e
        raise RteError(502, "RTE : jeton refusé")
