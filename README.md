# Piùnaise

Jeu de géographie quotidien. Chaque jour, une partie de 10 lieux à épingler sur une carte sans noms. Les 7 premiers valent jusqu'à 100 points. Les 3 derniers sont des bonus : la carte perd ses frontières et chaque lieu vaut jusqu'à 200 points. Une partie rapporte au maximum 1 300 points.

## Lancer en local

Il faut Node 24 ou plus récent.

```bash
npm install
```

```bash
npm start
```

Le jeu répond sur http://localhost:4173. Le fichier `.env` fourni active la connexion de test. Sur l'écran d'accueil, "Connexion de test" avec l'adresse `admin@punaise.test` ouvre un compte admin sans passer par Google.

```bash
npm test
```

## Règles du jeu

- Une seule partie par jour, la même pour tout le monde. Elle change à minuit, heure de Paris.
- Chaque partie tire 4 lieux connus, 4 de notoriété moyenne et 2 difficiles, dans un ordre mélangé. À l'intérieur d'un niveau, le choix est un hasard pur, sans regard pour le type de lieu. Un lieu ne revient qu'une fois son niveau épuisé.
- Le niveau d'un lieu vient du nombre de Wikipédia qui ont une page sur lui, avec des seuils par type (`FAME_CUTS` dans `src/db.js`).
- Une ville entre au tirage par sa notoriété ou par sa place dans son pays : capitale économique, deuxième ou troisième ville. Les petites villes sans notoriété restent dans le fichier mais ne sont jamais tirées (`cityTier` dans `src/db.js`).
- Sous 30 000 habitants, une ville se joue si ses pages Wikipédia française et anglaise ont été lues au moins 12 000 fois en 60 jours. Saint-Tropez, Nuuk et Chamonix passent, les villages que seuls des robots ont documentés non.
- Sous le nom du lieu, le jeu affiche sa région puis son pays : l'État aux États-Unis ("Californie, États-Unis"), la région en France, le Land en Allemagne. Un lieu à cheval sur plusieurs régions n'affiche que son pays.
- Un lieu à cheval sur deux ou trois pays les affiche tous, du plus grand au plus petit ("France et Espagne" sous Pyrénées). Les micro-États de moins de 1 000 km² ne comptent pas, et au-delà de trois pays le lieu n'en affiche aucun.
- Une île ou un pays insulaire ne dépasse pas 30 000 km². La Sicile passe, la Grande-Bretagne et Taïwan non.
- La vitesse compte, et le temps est limité à 30 secondes par lieu. Seule une réponse en moins d'une seconde garde tous ses points. Ensuite le score baisse d'un point de pourcentage par seconde, jusqu'à 70 % à 30 secondes (`SPEED` dans `src/game.js`).
- À 30 secondes, la réponse part toute seule. Une punaise posée compte telle quelle. Sans punaise, le lieu vaut zéro et la carte montre seulement où il était.
- Un pin perso ne revient pas avant 20 jours. Une partie en contient 2 au maximum, parmi les 7 premiers lieux.
- Le score d'un lieu est plein dans sa zone, puis baisse avec la distance au bord de cette zone. À 1 000 km du bord, il reste 37 points sur 100.
- Un lieu ponctuel a pour zone un cercle serré : 10 km pour un monument, 15 km pour une ville, 20 km pour un sommet.
- Un lieu étendu (lac, île, pays insulaire, vallée, parc national, chaîne de montagnes, site naturel) a pour zone son contour réel, relevé dans OpenStreetMap et allégé à 260 points au plus. Un lieu sans contour fermé, comme une chaîne de montagnes, garde un ovale orienté. Sans aucune donnée, il reçoit un cercle de même surface que lui.
- Une fois la réponse validée, la carte trace en vert la zone du score plein.
- La réponse validée, le jeu affiche deux ou trois phrases sur le lieu : le début de son article dans Wikipédia en français, avec un lien vers l'article. Ce texte ne part jamais avant la réponse, il nomme souvent le pays.
- Après la partie du jour, le bouton "Jouer une partie d'essai" tire 10 nouveaux lieux, hors classement, autant de fois qu'on veut.
- La carte montre les aires urbaines et les grands axes à partir du zoom 4, avec une légende.
- Le classement départage les ex æquo par le temps total, mesuré par le serveur.

## Comptes

- Sans compte, le joueur choisit un pseudo. Sa progression est liée à son navigateur.
- Avec une connexion Google, Apple, Microsoft, Discord ou Facebook, la progression suit le joueur sur tous ses appareils.
- Un invité qui se connecte ensuite garde son pseudo et son historique.
- Un joueur connecté peut relier un second fournisseur dans "Mon compte". L'un ou l'autre ouvre alors le même compte.
- Deux connexions qui portent la même adresse vérifiée rejoignent le même compte. Google, Apple et Discord garantissent l'adresse. Microsoft et Facebook ne la garantissent pas : le jeu ne la retient pas.
- Pendant la saisie d'un pseudo, le jeu dit s'il est libre ou déjà pris.

Un invité garde sa fiche s'il se connecte depuis le navigateur où il a joué : le jeu le reconnaît par son cookie. Depuis un autre navigateur, la connexion crée une seconde fiche, au prénom donné par le fournisseur. L'admin réunit alors les deux dans `/admin`, "Voir le suivi des joueurs", onglet "Joueurs". La première fiche choisie est versée dans la seconde, puis supprimée. Les parties des jours que la seconde n'a pas joués sont reprises, les autres sont perdues. Les connexions, les sessions et les pins perso suivent. Seul l'admin peut fusionner : un invité n'a aucune preuve d'identité hors de son cookie.

Chaque fournisseur s'active quand ses identifiants sont remplis dans `.env`. Son bouton apparaît alors sur l'accueil. Sans aucun identifiant, le jeu se joue au pseudo.

| Fournisseur | Variables | Où créer les identifiants | À savoir |
|---|---|---|---|
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | console.cloud.google.com | Gratuit, étapes détaillées plus bas |
| Apple | `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_FILE` | developer.apple.com | Demande le programme Apple Developer, payant à l'année |
| Microsoft | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | portal.azure.com, "Inscriptions d'applications" | Choisir les comptes personnels et professionnels |
| Discord | `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | discord.com/developers | Gratuit |
| Facebook | `FACEBOOK_CLIENT_ID`, `FACEBOOK_CLIENT_SECRET` | developers.facebook.com | L'ouverture au public demande une vérification par Meta |

Chez chacun, l'adresse de retour à déclarer est `https://piunaise.app/auth/<fournisseur>/callback`, par exemple `https://piunaise.app/auth/discord/callback`.

Pour Apple, l'identifiant client est un "Services ID", et la clé privée est le fichier `.p8` téléchargé une seule fois. Range-le dans le dossier `data` du serveur et donne son chemin dans `APPLE_PRIVATE_KEY_FILE`, par exemple `/app/data/apple.p8` dans le conteneur.

Seul le parcours Google a un mode d'essai local, la connexion simulée. Les quatre autres sont testés contre de faux fournisseurs écrits d'après leur documentation : la première connexion réelle de chacun est à vérifier.

### Activer la connexion Google

Le bouton Google reste caché tant que `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` sont vides. Pour les obtenir, dans la console Google Cloud (https://console.cloud.google.com) :

1. Crée un projet, par exemple "Piunaise".
2. Dans "Google Auth Platform", remplis l'écran de consentement : nom de l'application, adresse d'assistance, audience "Externe".
3. Dans "Audience", publie l'application. En mode test, seuls les comptes que tu listes peuvent se connecter. Le jeu ne demande que le prénom et l'adresse, donc Google ne réclame aucune validation.
4. Dans "Clients", crée un client OAuth de type "Application Web". Origine JavaScript autorisée : `https://piunaise.app`. URI de redirection autorisé : `https://piunaise.app/auth/google/callback`.
5. Recopie l'identifiant et le secret dans le `.env` du serveur, sans les écrire ailleurs.

Pour essayer Google sur ton poste, ajoute au même client l'URI `http://localhost:4173/auth/google/callback` et remplis le `.env` local.

## Pins perso

La page `/admin` est ouverte aux comptes dont une adresse vérifiée figure dans `ADMIN_EMAILS`. Tu cliques sur la carte, tu donnes un titre, un indice facultatif, un type de lieu et une précision :

| Précision | Score plein | Il reste 37 points à |
|---|---|---|
| Monde | dans 25 km | 1 000 km de plus |
| Pays | dans 5 km | 150 km de plus |
| Ville | dans 150 m | 3 km de plus |

Un pin déjà sorti dans une partie ne se supprime pas, il se désactive, pour garder l'historique.

## Carte et cache

La carte de jeu est dessinée dans le navigateur à partir de tuiles vectorielles OpenFreeMap, avec un style sans aucun nom de lieu. Le serveur garde chaque tuile sur disque dans `data/tiles` après le premier téléchargement, et précharge la vue du monde au démarrage. `TILE_CACHE_MAX_MB` plafonne la taille du cache.

La page admin charge une carte avec noms de lieux directement chez OpenFreeMap.

## Données

Tout vit dans `data/`, qui n'est pas versionné :

- `data/punaise.db` : joueurs, parties, pins, classements.
- `data/tiles/` : cache de la carte, supprimable sans perte.

Le catalogue vient de Wikidata et tient dans `catalog/catalog.json` : 6 743 lieux, dont 4 518 se jouent. Les ovales des lieux étendus viennent d'OpenStreetMap et tiennent dans `catalog/zones.json`, leurs contours réels dans `catalog/shapes.json`. `npm run catalog` régénère le catalogue et les ovales, `npm run zones` seulement les ovales, `npm run shapes` seulement les contours. Les textes sur les lieux viennent de Wikipédia en français (CC BY-SA 4.0) et tiennent dans `catalog/texts.json`, que `npm run texts` régénère.

Le constructeur accepte six options pour ne refaire qu'une partie du travail :

- `node scripts/build-catalog.mjs --only=ile,vallee` ne reconstruit que ces types.
- `node scripts/build-catalog.mjs --links` relit la notoriété de tous les lieux.
- `node scripts/build-catalog.mjs --cities` relit la population des villes, leur rang dans leur pays et les lectures des petites villes.
- `node scripts/build-catalog.mjs --countries` relit seulement les pays des lieux à cheval sur plusieurs.
- `node scripts/build-catalog.mjs --regions` relit seulement la région de chaque lieu.
- `node scripts/build-catalog.mjs --views` relit seulement les lectures des petites villes. Le relevé prend environ 3 minutes.

## Organisation du code

| Fichier | Rôle |
|---|---|
| `server.js` | Routes HTTP, fichiers statiques, garde-fous |
| `src/config.js` | Lecture de `.env` |
| `src/store.js` | Accès à la base : SQLite ou Postgres, même interface |
| `src/db.js` | Schéma, types de lieux, chargement du catalogue |
| `src/game.js` | Tirage quotidien, score, progression |
| `src/auth.js` | Sessions, pseudos, comptes et identités reliées |
| `src/providers.js` | Parcours de connexion de chaque fournisseur |
| `src/assets.js` | Empreinte de contenu dans l'adresse des fichiers de la page |
| `src/events.js` | Journal du serveur et suivi des joueurs |
| `src/leaderboard.js` | Classements jour, 7 jours, général |
| `src/admin.js` | Pins perso |
| `src/tiles.js` | Cache des tuiles de carte |
| `public/` | Interface |

## Mise en ligne sur le NUC

Le jeu est prévu pour tourner sur le NUC, relié à https://piunaise.app par le tunnel Cloudflare qui y tourne déjà. Le tunnel fournit le HTTPS et n'ouvre aucun port sur la box. Le jeu suit les conventions de `/opt/stacks` : il écoute sur `127.0.0.1:4173`.

1. Chez Cloudflare, ajoute le domaine `piunaise.app` et remplace les serveurs de noms chez le vendeur du domaine par ceux que Cloudflare indique.
2. Dans le tableau de bord Zero Trust, ouvre le tunnel du NUC et ajoute-lui le nom d'hôte public `piunaise.app`, service `http://127.0.0.1:4173`.
3. Crée les identifiants Google, comme décrit dans "Activer la connexion Google".
4. Sur le NUC, clone le dépôt dans `/opt/stacks/piunaise`, puis copie `.env.production.example` en `.env`, remplis-le et lance `chmod 600 .env`.
5. Lance le jeu :

```bash
docker compose up -d --build
```

Le dossier `data` du NUC garde la base, le cache de tuiles et les sauvegardes. Il doit appartenir à l'utilisateur 1000, celui du conteneur.

Après une modification du `.env`, `docker compose up -d` recrée le conteneur avec les nouvelles valeurs.

## Versions

Le numéro de version suit le versionnage sémantique, `majeure.mineure.correctif`, et n'est écrit que dans `package.json`. Le serveur le renvoie sur `/healthz`, et le jeu l'affiche sur l'accueil et dans "Mon compte". `CHANGELOG.md` décrit chaque version.

| Changement | Numéro qui monte | Exemple |
|---|---|---|
| Correction sans effet sur les règles ni sur les scores | correctif | 0.2.0 vers 0.2.1 |
| Nouvelle fonction, ou règle du jeu modifiée | mineure | 0.2.1 vers 0.3.0 |
| Règles stabilisées, puis tout changement qui rend les anciens scores incomparables | majeure | 0.9.0 vers 1.0.0 |

Publier une version :

1. Ajoute sa section en haut de `CHANGELOG.md`.
2. Monte le numéro avec `npm version minor --no-git-tag-version`, ou `patch` pour un correctif. Un test échoue si `CHANGELOG.md` ne décrit pas ce numéro.
3. Valide le tout dans un commit, pose l'étiquette `v` suivie du numéro, par exemple `v0.3.0`, puis pousse le commit et l'étiquette.

Pousser l'étiquette suffit : le NUC se met à jour seul, comme décrit ci-dessous.

## Mise en ligne automatique

Le NUC n'est pas joignable depuis Internet, donc GitHub ne lui envoie rien. C'est lui qui va chercher les nouvelles versions.

| Étape | Où | Ce qui se passe |
|---|---|---|
| 1 | Ton poste | Tu pousses une étiquette `vX.Y.Z` |
| 2 | GitHub Actions | Les tests passent, l'image Docker se construit et démarre |
| 3 | GitHub Actions | La branche `en-ligne` avance sur ce commit |
| 4 | NUC, toutes les 2 minutes | Il voit que `en-ligne` a bougé |
| 5 | NUC | Copie de la base, construction, bascule, contrôle de `/healthz` |
| 6 | NUC | Si le contrôle échoue, retour à l'image précédente |

Le workflow est dans `.github/workflows/ci.yml`. Les tests et la construction de l'image tournent aussi à chaque envoi sur `main`, sans rien mettre en ligne. La branche `en-ligne` n'est écrite que par GitHub : elle désigne toujours une version qui a passé les tests.

Le NUC attend qu'aucun joueur n'ait un lieu ouvert avant de basculer, cinq minutes au plus. Une version dont la mise à jour échoue n'est pas retentée : il faut en publier une autre.

Sur le NUC, tout l'état est dans `/opt/stacks/piunaise/data/deploiement` :

| Fichier | Rôle |
|---|---|
| `journal.log` | Ce que la mise à jour automatique a fait, avec les heures |
| `sauvegardes/` | La base avant chaque mise à jour, 10 copies gardées |
| `construction.log` | Le détail de la dernière construction ratée |
| `pause` | S'il existe, plus aucune mise à jour automatique |
| `echec` | Le commit dont la mise à jour a échoué |

Une mise en ligne réussie apparaît aussi dans le journal de la page de suivi.

Suspendre les mises à jour, puis les reprendre :

```bash
ssh homelab touch /opt/stacks/piunaise/data/deploiement/pause
```

```bash
ssh homelab rm /opt/stacks/piunaise/data/deploiement/pause
```

Revenir à une version précédente se fait en deux temps. Suspends d'abord les mises à jour, sinon le NUC remettrait la dernière version au passage suivant. Puis, dans `/opt/stacks/piunaise` :

```bash
git checkout v0.2.2 && docker compose up -d --build
```

La base n'est pas touchée par un retour arrière. `https://piunaise.app/healthz` répond avec le numéro en service.

La tâche planifiée du NUC lance `~/.local/bin/piunaise-deploiement`, une copie de `deploy/nuc-lanceur.sh` installée une fois. Ce lanceur exécute `deploy/nuc-deploy.sh` tel qu'il est dans la branche `en-ligne` : le script de mise à jour suit donc les versions du jeu. L'en-tête de `deploy/nuc-lanceur.sh` donne les deux commandes d'installation.

## Journal et suivi

Le serveur écrit une ligne par requête et par action de joueur, au format `clé=valeur` :

```text
2026-11-27T15:57:46.357Z reponse joueur=3 pseudo=Camille partie=jour lieu=1 titre=Crète type=ile manque=non km=1828 points=19 secondes=4.2
2026-11-27T15:57:46.357Z http methode=POST chemin=/api/guess statut=200 ms=1 joueur=3 pseudo=Camille
```

Les heures de ces lignes sont en temps universel. Les fichiers de la page et les tuiles de carte n'y entrent qu'en cas d'échec, ou avec `LOG_LEVEL=debug`.

Trois façons de lire ce qui se passe :

| Où | Commande ou chemin | Ce qu'on y voit |
|---|---|---|
| Sur le NUC, en direct | `docker logs -f piunaise` | Toutes les lignes, au fil de l'eau |
| Dans le jeu | `/admin`, puis "Voir le suivi des joueurs" | 14 jours de chiffres, les lieux du jour, le journal filtrable |
| Dans un terminal | `npm run journal`, ou `docker exec piunaise node scripts/journal.mjs` sur le NUC | Les derniers événements, ou le tableau des jours avec `--jours` |

`docker logs piunaise 2>&1 | grep reponse` ne garde que les réponses. `grep "pseudo=Camille"` suit un joueur.

Les actions de joueur sont aussi enregistrées dans la table `events` :

| Événement | Moment |
|---|---|
| `visite` | La page s'ouvre, avec le type d'appareil, le système et le navigateur |
| `inscription` | Un invité choisit son pseudo |
| `connexion_depart`, `connexion`, `connexion_echec` | Un joueur part chez un fournisseur, en revient connecté, ou échoue |
| `partie_debut`, `lieu_affiche` | Un lieu s'affiche pour la première fois |
| `reponse` | Une réponse, avec l'écart, les points, le temps et la position posée |
| `partie_fin` | La partie se termine, avec le score et le temps total |
| `classement`, `partage` | Le classement est ouvert, le résultat est copié |
| `pseudo_change`, `deconnexion` | Le joueur change de pseudo ou se déconnecte |
| `erreur_page`, `erreur_serveur` | Une erreur dans le navigateur d'un joueur, ou sur le serveur |

Le suivi ne garde aucune adresse IP. Un visiteur sans compte est compté par une empreinte calculée à partir de son adresse, de son navigateur et de la date : elle change chaque jour et ne permet pas de retrouver l'adresse. Les événements de plus de 180 jours sont supprimés. Les joueurs sont suivis par leur numéro et leur pseudo, donc ce suivi est une donnée personnelle : préviens tes joueurs si le jeu sort du cercle d'amis.

La page de suivi demande un compte admin, donc une connexion Google configurée et ton adresse dans `ADMIN_EMAILS`. Sans cela, il reste `docker logs` et `npm run journal`.

## Sauvegardes

Le serveur copie la base chaque jour dans `data/backups/punaise-AAAA-MM-JJ.db`, au démarrage puis dans l'heure qui suit minuit. Il garde les 14 dernières copies. Une copie se restaure en arrêtant le jeu et en la recopiant sur `data/punaise.db`. Ces copies vivent sur le même disque que la base : pour survivre à une panne du NUC, recopie le dossier ailleurs.

## Changer d'hébergement

Le jeu ne dépend pas du NUC. Trois chemins existent, du plus simple au plus lourd.

**Un autre serveur avec un disque.** Tout hébergeur qui lance un conteneur Docker avec un volume convient : un VPS, Fly.io, Railway. L'image est la même. Le déménagement tient en trois gestes : arrêter le jeu, copier le dossier `data`, relancer `docker compose up -d --build` ailleurs avec le même `.env`. Joueurs, scores et sessions suivent.

**Les données vers Supabase ou un autre Postgres.** Une commande écrit toute la base en SQL pour Postgres : schéma, données, index, clés étrangères et compteurs.

```bash
npm run export:postgres
```

Le fichier arrive dans `data/export/` et se charge dans une base vide, par l'éditeur SQL de Supabase ou par `psql`. Chaque table y reçoit la sécurité par ligne, sans règle : l'API publique de Supabase ne peut donc ni lire ni écrire ces tables. L'export a été chargé dans un Postgres 16 et comparé à la base d'origine, ligne pour ligne.

**Le jeu branché en direct sur Postgres.** Le serveur sait parler aux deux bases. Sans réglage il garde son fichier SQLite. Avec `DATABASE_URL` dans `.env`, il se connecte à Postgres, crée ses tables au premier démarrage et y charge le catalogue. Pour garder les joueurs et les scores, charge d'abord l'export ci-dessus dans la base vide, puis démarre le jeu.

```
DATABASE_URL=postgresql://utilisateur:motdepasse@hote:5432/postgres
```

Avec Supabase, prends l'adresse de connexion directe ou celle du pooler en mode session, et donne le certificat de leur autorité par `DATABASE_CA_FILE`. Les sauvegardes quotidiennes du jeu ne concernent que SQLite : avec Postgres, elles reviennent à l'hébergeur de la base.

Le code du jeu est le même pour les deux moteurs (`src/store.js`). Le SQL s'écrit une seule fois, dans ce que SQLite et Postgres comprennent tous les deux.

## Avant de publier

`DEV_LOGIN` doit rester à 0 hors de ton poste. Le serveur refuse de démarrer si cette option est active avec une adresse publique, et `docker-compose.yml` la force à 0.
