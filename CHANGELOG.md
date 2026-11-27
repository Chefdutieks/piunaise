# Journal des versions

Les numéros suivent le versionnage sémantique : `majeure.mineure.correctif`. Le format des sections est celui de [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/). Le numéro courant est écrit dans `package.json`, et le serveur le renvoie sur `/healthz`.

Tant que la majeure vaut 0, les règles du jeu peuvent encore changer d'une mineure à l'autre.

## [0.2.1] - 2026-11-27

### Corrigé

- Après une mise à jour, un joueur déjà venu gardait l'ancienne interface pendant 4 heures. Cloudflare remplaçait l'en-tête "no-cache" de `app.js` et de `style.css` par cette durée. La nouvelle page arrivait donc avec l'ancien script, et "Mon compte" ne s'ouvrait plus. Chaque fichier de la page porte maintenant l'empreinte de son contenu dans son adresse : un fichier modifié change d'adresse, et aucun cache ne peut servir l'ancien à sa place.

## [0.2.0] - 2026-11-27

### Ajouté

- Connexion avec Google, Apple, Microsoft, Discord ou Facebook. Chaque bouton, avec le logo du fournisseur, apparaît sur l'accueil et dans "Mon compte" dès que ses identifiants sont remplis dans `.env`. Un invité qui se connecte garde son pseudo et son historique.
- Phrase "Connecte-toi pour retrouver tes scores sur tous tes appareils" au-dessus des boutons, et bouton "Me connecter pour garder mes scores" à la fin d'une partie jouée en invité.
- Un joueur connecté peut relier un second fournisseur à son compte. Deux connexions à la même adresse vérifiée rejoignent le même compte.
- Pendant la saisie d'un pseudo, le jeu dit s'il est libre ou déjà pris.
- Slogan de l'accueil : "Dix lieux, un essai et une dignité à défendre".
- Message de confirmation au retour du fournisseur, avec le pseudo du compte.
- Numéro de version affiché sur l'accueil et dans "Mon compte", renvoyé par `/healthz` et écrit au démarrage dans le journal du serveur.
- Tests de chaque parcours de connexion contre un faux fournisseur : adresse de retour, jeton anti-CSRF, jetons refusés, secret signé d'Apple.
- Table `identities` : une ligne par fournisseur relié à un joueur. Les comptes Google existants y sont recopiés au démarrage.

### Modifié

- Le type de lieu ("Montagne ou volcan", "Île") prend la place du compteur, juste au-dessus du nom. Des joueurs ne savaient pas ce qu'était "K2, Pakistan". Le compteur "Lieu 1 sur 7" passe à droite.
- Le zoom de la carte est plus rapide sur ordinateur. Un cran de molette vaut environ 0,55 niveau de zoom au lieu de 0,15. Le défilement à deux doigts va deux fois plus vite, et le pincement sur un pavé tactile quatre fois plus vite.
- Le texte des règles sur l'accueil est découpé en quatre paragraphes, avec la première phrase en accroche.
- Une adresse que le fournisseur ne garantit pas n'est plus retenue. Elle ne peut donc ni ouvrir la page admin ni rattacher une connexion à un compte existant. La page admin s'ouvre à tout compte dont une adresse vérifiée figure dans `ADMIN_EMAILS`.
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
