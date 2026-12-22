# Relais Python OptiWatt (Railway)

Relaie `GET /api/<type>` vers conso.boris.sh avec CORS, cache et quotas par jour
(règles d'appel dans `politique.py`, d'après https://conso.boris.sh/blocage-ip/).
Sert aussi `GET /api/prix_day_ahead?debut=AAAA-MM-JJ&fin=AAAA-MM-JJ` : prix day-ahead France
et consommation France réalisée (pour pondérer le prix moyen du marché),
au pas de 15 min, lues sur ENTSO-E (`marche.py`) et mises en cache par mois, ainsi que
`GET /api/desequilibre?debut=&fin=` : déséquilibre du système (MW) et prix des écarts publiés par RTE
sur ENTSO-E (`reseau.py`, articles 17.1.H et 17.1.G), avec le même token et le même cache.
Bibliothèque standard uniquement.

```bash
python main.py                 # http://localhost:8787
python -m pytest               # tests
```

Variables d'environnement : `ALLOWED_ORIGINS`, `PRM_DAILY_LIMIT` (3), `IP_DAILY_LIMIT` (12), `GLOBAL_DAILY_LIMIT` (100),
`STATE_DIR` (dossier des compteurs du jour ; par défaut le volume Railway, s'il existe), `MIN_INTERVAL` (2 s), `BLOCK_PAUSE_HOURS` (24), `CACHE_DAYS` (7), `RETRY_HOURS` (4), `CACHE_MAX_ENTRIES` (1000),
`ENTSOE_TOKEN` (token API ENTSO-E, active les prix de gros et `/api/desequilibre`),
`MARKET_RATE_LIMIT` (60 mois/h/IP), `DESEQUILIBRE_CACHE_MIN` (10), `PORT` (fourni par Railway).

`GET /api/desequilibre/dernier` renvoie la dernière valeur publiée par RTE, par exemple
`{"heure":"2026-12-13T14:00","mw":-850.5,"prix_ecart":190.0,"age_min":32,…}` (MW, négatif = déficit). C'est la seule
route ouverte aux appels sans en-tête `Origin` : elle sert l'écran AMOLED de home-center, qui
l'interroge toutes les 15 minutes. Le relais ne redemande les dernières 24 heures à ENTSO-E qu'au plus
toutes les `DESEQUILIBRE_CACHE_MIN` minutes, quel que soit le nombre d'écrans.

Déploiement Railway : New Project → Deploy from GitHub repo → `conso_electrique`,
puis Settings → Root Directory = `server`, et Networking → Generate Domain.

Archive Ecowatt : `ecowatt_archive.py`, lancé par GitHub Actions (`.github/workflows/ecowatt.yml`) avec les
secrets `RTE_ECOWATT_ID` / `RTE_ECOWATT_SECRET` ; il écrit `ecowatt/AAAA-MM.json` dans la branche `donnees`.
