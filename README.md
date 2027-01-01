# OptiWatt ⚡

Visualisez la consommation de votre compteur Linky sous forme de heatmaps (jour × heure), directement dans votre navigateur.

**Application :** https://elmetayer.github.io/conso_electrique/ · **Documentation :** [docs.html](https://elmetayer.github.io/conso_electrique/docs.html)

- **Mon compteur Linky** : courbe de charge via [conso.boris.sh](https://conso.boris.sh). On renseigne d'abord le PRM et le token ; l'application propose ensuite une période d'après l'historique déjà gardé par le relais et les appels encore possibles.
- **Un ou plusieurs fichiers** : CSV ou Excel (Enedis, fournisseur…), colonnes et unité reconnues automatiquement, vue « par mois » ou « par jour », sans limite de durée.
- **Comparer deux PRM** : consommation d'un second compteur (API ou fichier) face au premier, en heatmaps côte à côte, en heatmap d'écart ou en profil journalier.
- **Décomposer la consommation** : retire du total des appareils mesurés (fichier de courbe de charge) et estime la part liée à la température du département, chauffage et climatisation (ODRÉ, complété par Open-Meteo pour les dernières semaines) ou à un autre signal.
- **CO₂** : un choix sur la carte convertit la consommation en grammes de CO₂, selon l'intensité de la production française à chaque créneau (RTE éco2mix, lu directement sur ODRÉ).
- **Heure du pic** : dans « Tension réseau », l'heure de votre pic de consommation comparée à celle du pic national (RTE éco2mix).
- **Tarif idéal** : la forme de tarif (plages, saisons, jours chers, prix spot) qui donne la facture la plus basse dans « Coût de ma consommation », ou qui rembourse une batterie dans « Batterie » ; on peut aussi décrire son propre tarif à règles.
- Pas de temps d'1 heure ou de 30 minutes (le plus fin, une case par mesure Linky), indicateurs (énergie, pic), plafond de puissance souscrite, export PNG / SVG / CSV, données d'exemple (`?demo`).

## Architecture

```
Navigateur ──► GitHub Pages (web/, site statique)
     │
     └─ compteur Linky ──► Relais Python sur Railway (server/) ──► conso.boris.sh ──► Enedis
```

| Dossier | Rôle |
|---|---|
| `web/` | Site statique (Vite + [Observable Plot](https://observablehq.com/plot/)), publié sur GitHub Pages |
| `server/` | Relais Python (bibliothèque standard, et `cryptography` pour l'historique) hébergé sur Railway |
| `python/` | CLI `optiwatt` : récupération longue durée → CSV, indicateurs |
| `legacy/` | Ancienne application R Shiny (référence) |

**Pourquoi un relais ?** conso.boris.sh n'envoie pas d'en-têtes CORS : un navigateur ne peut pas l'appeler depuis github.io. Le relais fait l'appel côté serveur et ajoute ces en-têtes. Un premier essai avec un Cloudflare Worker a été abandonné : conso.boris.sh bloque les IP partagées de Cloudflare. L'IP sortante de Railway, elle, est acceptée.

L'import de fichier n'utilise pas le relais : il est traité entièrement dans le navigateur.

**Un seul jeu de données à la fois :** le bloc de chargement (compteur ou fichier) se réduit à une ligne une fois les données affichées.

**Cinq onglets, un à la fois :** Conso, Décomposer, Coût de ma consommation (« Prix » sur petit écran), Tension et Batterie (barre en bas de l'écran sur téléphone, en haut sur ordinateur). « Coût de ma consommation » a deux blocs : « Face au prix spot » (saisie de son tarif) et « Face à une autre offre » (second tarif, prix idéal). Les réglages de la carte sont dans Conso, où ils servent aussi à la comparaison de deux compteurs.

**Passer de l'application à la documentation :** les mesures affichées ne vivent qu'en mémoire. `web/src/pages.js` ouvre donc `docs.html` et `algorithme.html` à la place de l'application, sans recharger la page, puis la réaffiche telle quelle. Actualiser la page efface toujours les mesures.

## Le relais : règles d'appel à conso.boris.sh

Tous les visiteurs passent par l'unique IP du relais, et conso.boris.sh bloque les IP abusives sans avertissement ni déblocage. Le relais applique donc ses [règles d'usage](https://conso.boris.sh/blocage-ip/) (`server/politique.py`) :

- **3 appels par jour et par PRM**, erreurs comprises, quelle que soit l'IP du visiteur. S'y ajoutent 12 appels par jour et par IP cliente, et 100 par jour pour tout le relais. Au-delà, le relais répond `429` sans contacter conso.boris.sh.
- **Un seul appel à la fois**, espacés d'au moins 2 secondes, sans nouvelle tentative automatique.
- **Pause générale** de 24 h si conso.boris.sh bloque l'IP, d'une heure au moins s'il répond `429`.
- **Cache** : 7 jours pour une réponse complète, 4 h s'il manque des jours ou si la requête est refusée (4xx), 1 h pour une panne (5xx). Il vit dans la RAM du conteneur Railway et contient au plus 1 000 réponses (~15 Mo).
- **Requêtes invalides** (PRM, dates, plus de 7 jours) refusées sans être transmises.

**Historique** (`server/historique.py`) : chaque courbe de charge reçue est gardée sur le volume, dans un fichier par couple PRM + token, chiffré avec une clé tirée de ce couple et jamais enregistrée. Le site le lit avec `GET /api/historique` et ne demande à conso.boris.sh que les jours qui manquent : 21 jours le premier jour, puis davantage à chaque visite. `DELETE /api/historique` l'efface. Un nouveau token ouvre un nouvel historique.

`GET /api/budget?pointId=` donne les appels restants du jour. Le site les affiche et propose une période en conséquence.

Les compteurs survivent aux redémarrages si le service Railway a un volume (n'importe quel point de montage, détecté par `RAILWAY_VOLUME_MOUNT_PATH`). Sans volume, ils repartent à zéro et l'historique est désactivé. Le cache des réponses est toujours en mémoire. Les réglages sont dans la [documentation](https://elmetayer.github.io/conso_electrique/docs.html#relais).

## Démarrage rapide

```bash
cd web && npm install && npm run dev        # http://localhost:5173/?demo
npm test                                     # tests JS (Vitest)
cd ../server && pip install -r requirements.txt && python main.py               # relais local sur http://localhost:8787
python -m pytest                             # tests du relais
cd ../python && pip install -e ".[dev]" && pytest
```

## Déploiement

| Élément | Où | Comment |
|---|---|---|
| Site | GitHub Pages | *Settings → Pages → Source : GitHub Actions*. Chaque push sur `master` teste, construit et publie (`.github/workflows/deploy.yml`). |
| Relais | Railway | Service relié au repo, *Root Directory* = `server`. Redéployé à chaque push touchant `server/`. |
| Lien entre les deux | GitHub | Variable de dépôt `VITE_PROXY_URL` = URL Railway (*Settings → Secrets and variables → Actions → Variables*). |
