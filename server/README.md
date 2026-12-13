# Relais Python OptiWatt (Railway)

Relaie `GET /api/<type>` vers conso.boris.sh avec CORS, cache (12 h) et limite par IP.
Sert aussi `GET /api/prix_day_ahead?debut=AAAA-MM-JJ&fin=AAAA-MM-JJ` : prix day-ahead France
et consommation France réalisée (pour pondérer le prix moyen du marché),
au pas de 15 min, lues sur ENTSO-E (`marche.py`) et mises en cache par mois.
Bibliothèque standard uniquement.

```bash
python main.py                 # http://localhost:8787
python -m pytest               # tests
```

Variables d'environnement : `ALLOWED_ORIGINS`, `CACHE_HOURS` (12), `CACHE_MAX_ENTRIES` (1000), `RATE_LIMIT` (30/h/IP),
`ENTSOE_TOKEN` (token API ENTSO-E, active les prix de gros),
`RTE_BALANCING_ID` / `RTE_BALANCING_SECRET` (application RTE Balancing Energy, active `/api/desequilibre`), `MARKET_RATE_LIMIT` (60 mois/h/IP), `DESEQUILIBRE_CACHE_MIN` (10), `PORT` (fourni par Railway).

`GET /api/desequilibre/dernier` renvoie la dernière valeur publiée par RTE, par exemple
`{"heure":"2026-12-13T14:00","mw":-850.5,"age_min":32,…}` (MW, négatif = déficit). C'est la seule
route ouverte aux appels sans en-tête `Origin` : elle sert l'écran AMOLED de home-center, qui
l'interroge toutes les 15 minutes. Le relais ne redemande les dernières heures à RTE qu'au plus
toutes les `DESEQUILIBRE_CACHE_MIN` minutes, quel que soit le nombre d'écrans.

Déploiement Railway : New Project → Deploy from GitHub repo → `conso_electrique`,
puis Settings → Root Directory = `server`, et Networking → Generate Domain.

Archive Ecowatt : `ecowatt_archive.py`, lancé par GitHub Actions (`.github/workflows/ecowatt.yml`) avec les
secrets `RTE_ECOWATT_ID` / `RTE_ECOWATT_SECRET` ; il écrit `ecowatt/AAAA-MM.json` dans la branche `donnees`.
