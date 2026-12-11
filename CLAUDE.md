# Piùnaise, consignes pour Claude Code

Le `README.md` décrit les règles du jeu, l'organisation du code et la mise en ligne. Ce fichier ajoute ce qu'un agent doit savoir avant de modifier le code.

## Commandes

```bash
npm test        # node --test test/, sans réseau, à faire passer avant chaque commit
npm run dev     # serveur sur http://localhost:4173, relancé à chaque modification
```

Il faut Node 24 ou plus récent (`node:sqlite`). Dans une session cloud, `scripts/cloud-session.sh` installe les dépendances, place Node 24 en tête du `PATH` et crée un `.env` de développement. La connexion de test se fait avec l'adresse `admin@punaise.test`, qui ouvre un compte admin.

## Où regarder

| Sujet | Endroit |
|---|---|
| Tirage du jour, score, vitesse, progression, partie d'essai | `src/game.js` (`MAIN_PINS`, `SPEED`, `scoreFor`, `ensureDaily`, `submitGuess`, `startPractice`) |
| Schéma, niveaux de notoriété, chargement du catalogue | `src/db.js` (`FAME_CUTS`, `tierOf`, `seedCatalog`) |
| Routes HTTP et politique de sécurité du contenu | `server.js` |
| Écrans de la page | `public/app.js` (`show(view)`), `public/index.html`, `public/style.css` |
| Mesures envoyées par le navigateur | `public/rum.js`, contrôlées par les listes fermées de `src/rum.js` |
| Lieux | `catalog/*.json`, produits par `scripts/build-*.mjs` |

## Règles du code

- Toute lecture ou écriture de la base passe par `src/store.js` et reste asynchrone (`await stmt.get/all/run`, `await tx(...)`). Le même SQL tourne sur SQLite et sur Postgres : pas de fonction propre à un seul moteur.
- Un nouveau mode de jeu ne change ni le tirage ni le score de la partie du jour, sinon les classements cessent d'être comparables. Il a ses propres tables ou colonnes, et ses tests dans `test/`.
- Aucune adresse IP n'est écrite, ni en base ni dans le journal. Le journal des mesures n'accepte que des valeurs prévues dans `src/rum.js` : un nouveau temps s'ajoute à `TIMINGS`, une nouvelle vue à `VIEWS`.
- La page n'exécute que ses propres scripts (`script-src 'self'`). Pas de script ni de police chargés d'un autre domaine.
- Une étiquette de la carte donnerait la réponse : la carte du jeu ne montre aucun nom de lieu.

## Textes et vocabulaire

- Interface, commentaires, messages de commit et journal des versions sont en français.
- Messages de commit au format `feat: ...`, `fix: ...`, `chore: ...`, suivi d'une phrase en français qui dit ce qui change pour le joueur.
- Textes de l'interface : phrases courtes et concrètes, sans tirets longs, sans formules toutes faites, sans emoji décoratif.
- "Page de connexion" = la section `#welcome`, où l'on se connecte ou choisit un pseudo. "Page d'accueil" = le sas `#start` avec le hublot, d'où part chaque partie.

## Versions et publication

- Ne monte pas le numéro de version et ne pose pas d'étiquette : publier se fait par une étiquette `vX.Y.Z` que seul le propriétaire du dépôt pousse. Le proxy GitHub du cloud refuse d'ailleurs les étiquettes.
- Décris chaque changement visible dans une section `## [Non publié]` en haut de `CHANGELOG.md`, rubriques "Ajouté", "Modifié" ou "Corrigé".
- Travaille sur une branche et ouvre une pull request vers `main`. La CI y lance les tests et construit l'image Docker. Ne pousse jamais sur `main` ni sur `en-ligne`.
- La base des joueurs et le serveur de production ne sont pas joignables depuis une session cloud.
