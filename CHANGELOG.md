# Journal des versions

Les numéros suivent le versionnage sémantique : `majeure.mineure.correctif`. Le format des sections est celui de [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/). Le numéro courant est écrit dans `package.json`, et le serveur le renvoie sur `/healthz`.

Tant que la majeure vaut 0, les règles du jeu peuvent encore changer d'une mineure à l'autre.

## [0.2.0] - 2026-11-27

### Ajouté

- Connexion avec un compte Google. Le bouton apparaît sur l'accueil et dans "Mon compte" dès que `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` sont remplis dans `.env`. Un invité qui se connecte garde son pseudo et son historique.
- Slogan de l'accueil : "Dix lieux, un essai et une dignité à défendre".
- Message de confirmation au retour de Google, avec le pseudo du compte.
- Numéro de version affiché sur l'accueil et dans "Mon compte", renvoyé par `/healthz` et écrit au démarrage dans le journal du serveur.
- Tests du parcours Google contre un faux Google : adresse de retour, jeton anti-CSRF, jetons refusés.

### Modifié

- Le type de lieu ("Montagne ou volcan", "Île") prend la place du compteur, juste au-dessus du nom. Des joueurs ne savaient pas ce qu'était "K2, Pakistan". Le compteur "Lieu 1 sur 7" passe à droite.
- Le zoom de la carte est plus rapide sur ordinateur. Un cran de molette vaut environ 0,55 niveau de zoom au lieu de 0,15. Le défilement à deux doigts va deux fois plus vite, et le pincement sur un pavé tactile quatre fois plus vite.
- Le texte des règles sur l'accueil est découpé en quatre paragraphes, avec la première phrase en accroche.
- Un compte Google est refusé si Google ne confirme pas que son adresse est vérifiée. Avant, seul un refus explicite bloquait la connexion.
- Le README décrit la mise à jour du NUC par numéro de version.

## [0.1.0] - 2026-11-27

Première version en ligne sur https://piunaise.app.

### Ajouté

- Une partie par jour, la même pour tout le monde : 10 lieux, dont 3 bonus sans frontières qui valent double. Le maximum est de 1 300 points.
- 30 secondes par lieu. Le score baisse avec le temps, et un lieu sans punaise posée vaut zéro.
- Zone de score plein au contour réel du lieu pour 878 lieux, en ovale ou en cercle pour les autres.
- Catalogue de 4 518 lieux jouables, avec la région ou l'État, et quelques lignes sur le lieu une fois la réponse donnée.
- Comptes invités au pseudo, classements du jour, des 7 jours et depuis le début, parties d'essai.
- Page admin pour ajouter des pins perso.
- Base SQLite par défaut, Postgres avec `DATABASE_URL`, export complet vers Postgres.
- Image Docker, sauvegarde quotidienne de la base, 14 copies gardées.
