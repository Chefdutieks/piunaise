# Journal des versions

Les numéros suivent le versionnage sémantique : `majeure.mineure.correctif`. Le format des sections est celui de [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/). Le numéro courant est écrit dans `package.json`, et le serveur le renvoie sur `/healthz`.

Tant que la majeure vaut 0, les règles du jeu peuvent encore changer d'une mineure à l'autre.

## [Non publié]

### Ajouté

- Après le dernier lieu d'un salon, la carte montre la punaise de chaque joueur, comme entre deux lieux. Le résultat s'ouvre quand tout le salon a répondu.
- Sur l'écran de fin d'un salon, un lieu touché dans la liste montre où chacun a visé, avec son pseudo et ses points.

### Modifié

- Le classement du salon se lit en liste entre deux lieux : rang, places gagnées ou perdues, points du lieu, total. Les ex aequo partagent leur rang.
- Pendant un lieu, la bande du classement pâlit les joueurs qui cherchent encore. Un rond laiton marque ceux qui ont répondu.
- À la fin d'un salon, le classement final passe sous le score, avant la carte, avec l'écart au premier.

## [0.6.2] - 2026-12-17

### Ajouté

- L'hôte d'un salon Live choisit la carte : Monde ou France. Sur la carte de France, le salon joue les lieux du mode France, et le thème des pays devient les régions et les départements.
- Entre deux lieux d'un salon, la carte montre la punaise de chaque joueur, avec son pseudo et ses points.

### Modifié

- La pause entre deux lieux d'un salon passe de 8 à 10 secondes. Le lieu suivant s'ouvre sur la carte dézoomée.

## [0.6.1] - 2026-12-17

### Modifié

- L'adresse du jeu ouvre toujours la page d'accueil, avec les pastilles Monde, France et Live, même quand la partie du jour est finie. Le bouton "Voir mon résultat" y mène au résultat.
- L'écran de résultat a un bouton "Revenir à l'accueil", dans tous les modes.

## [0.6.0] - 2026-12-17

### Ajouté

- Un deuxième mode de jeu, France. La partie d'origine s'appelle désormais Monde, et la page d'accueil propose Monde, France et Live.
- Le mode France reprend les règles de Monde : 10 lieux par jour, la même partie pour tous, 30 secondes par lieu, 3 bonus sans frontières qui comptent double. Tous les lieux sont en France métropolitaine.
- Une partie France compte 5 villes, 2 régions ou départements, 2 monuments ou sites et 1 lieu de nature. 313 lieux en tout, dont les 13 régions et 95 départements.
- La carte du mode France est cadrée sur la France et ne peut pas en sortir.
- La carte du mode France montre les villes en points deux fois plus gros, jusqu'au zoom 8, et les rivières dès l'ouverture.
- Une ville du mode France se joue sur le contour de sa commune : cliquer n'importe où dans la commune vaut le score plein.
- Le score suit l'échelle de la France : il reste 37 points sur 100 à 100 km du bord de la zone, 50 km pour une région ou un département.
- Le mode France a son onglet au classement et son résultat à copier. L'écran de résultat de chaque mode mène à l'autre.
- Mode Live : un salon entre amis, choisi par la pastille "Live" de la page d'accueil. L'hôte partage un code de quatre lettres et règle la partie : 5, 10 ou 15 lieux, 15, 30 ou 60 secondes par lieu, une difficulté et un thème. Jusqu'à 12 joueurs jouent les mêmes lieux en même temps, et le classement du salon s'affiche 8 secondes après chaque lieu. Une partie de salon ne compte pas au classement du jour.

## [0.5.3] - 2026-12-02

### Corrigé

- Une requête vers `//` arrêtait le serveur : l'adresse était lue hors de toute protection. Elle reçoit maintenant une réponse 400, comme une adresse ou un cookie mal encodés, qui donnaient une erreur 500.
- Une réponse envoyée pour un lieu que le serveur n'avait pas encore montré était comptée en zéro seconde, donc au score plein. Elle est refusée.
- Une clé de partie d'essai inventée ouvrait une partie neuve, sans passer par la limite de 40 parties par heure. Seule une clé créée par le serveur est acceptée, et sa longueur est bornée. Les parties d'essai de plus de deux jours sont retirées chaque heure, et plus seulement au démarrage.
- Les limites de débit prenaient pour clé le début de `X-Forwarded-For`, que le visiteur remplit lui-même. Elles lisent `CF-Connecting-IP`, écrit par Cloudflare.
- Le relais de tuiles n'avait aucun frein. Un visiteur peut faire télécharger 180 tuiles par minute chez le fournisseur, 6 téléchargements au plus partent de front, et 60 demandes peuvent attendre. Une tuile déjà sur le disque n'est pas comptée. Le plafond du cache compte la place prise sur le disque, un bloc au moins par fichier : des tuiles vides ne peuvent plus le contourner.

## [0.5.2] - 2026-12-01

### Corrigé

- Le hublot de la page d'accueil montre la carte dès son premier dessin complet. Il attendait le repos de la carte, que MapLibre retient environ 300 ms après le dernier chargement : la carte était prête et restait cachée. Mesuré sur un ordinateur, en local : 328 ms avant, 86 ms après.
- Les deux couches de frontière déclarent leur visibilité dans le style. Sans cela, leur premier affichage rechargeait toutes les tuiles déjà dessinées.

### Modifié

- La carte se prépare pendant qu'un visiteur choisit son pseudo, cachée, au lieu d'être créée après son inscription. La page d'accueil la trouve déjà dessinée : 17 ms d'attente devant le hublot, mesurés en local. Rien ne part tant que le visiteur n'a pas touché au champ du pseudo.
- Les mesures `carte_prete` et `ouverture_carte` s'arrêtent au premier dessin complet, et non plus au repos de la carte. Elles baissent d'environ 250 ms d'une version à l'autre sans que le chargement ait changé. `ouverture_carte` n'est plus relevée après la page de connexion, où elle comptait le temps passé à choisir un pseudo.

### Ajouté

- La mesure `hublot_pret` : le temps entre l'affichage de la page d'accueil et la carte dessinée dans le hublot, une fois par visite.

## [0.5.1] - 2026-12-01

### Modifié

- La couleur d'un score a cinq paliers au lieu de quatre : vert franc à partir de 95 points, vert clair de 85 à 94, jaune de 70 à 84, orange de 40 à 69, rouge en dessous. Le vert exigeait 95 points : une punaise posée dans la zone du score plein en plus de 6 secondes sortait jaune. Elle reste maintenant verte jusqu'à 15 secondes, et ne descend jamais sous le jaune.
- Le résultat copié suit ces paliers : 🎯 pour le vert franc, puis 🟩, 🟨, 🟧 et 🟥.
- Hors de la zone, un score de 70 à 84 points s'accompagne du mot "Pas loin". "Tout près" commence à 85 points.

## [0.5.0] - 2026-11-30

### Ajouté

- Le dévoilement d'une réponse se joue en quatre temps. Un trait part de la punaise vers le lieu, et une étiquette posée dessus compte les kilomètres : plus la réponse est loin, plus le trait dure, de 0,45 à 1,3 seconde. La punaise du lieu tombe au bout du trait, une onde part de sa pointe et la zone du score plein apparaît. Les points montent ensuite de zéro au score, avec le total de la partie. Enfin le mot du score, la pastille du lieu et le texte sur le lieu se posent.
- Chaque score a son mot : "Dans le mille" quand la punaise est dans la zone, puis "À un cheveu", "Tout près", "Peut mieux faire", "À côté de la plaque", et "Trop tard" sans punaise posée.
- Un bonus compte d'abord ses points simples, puis un "×2" se plaque à côté et le nombre double.
- La punaise validée s'enfonce et passe à l'encre dès l'appui sur "Valider", sans attendre la réponse du serveur.
- Trois moments ont un son et une vibration : la validation, l'arrivée du trait, le doublement d'un bonus. Le navigateur fabrique les sons, aucun fichier n'est chargé. Un bouton rond à côté du score les coupe, et le choix est gardé sur l'appareil.
- Toucher la carte ou appuyer sur Entrée passe l'animation. Le bouton "Suivant" se débloque dès que le lieu est montré, avant la fin du compte des points. Un appareil réglé sur "moins de mouvement" voit le résultat d'un coup.
- Les pays du monde entrent au catalogue : 164 pays, en plus des 33 pays insulaires et cités-États déjà présents. Un pays se joue sur son vrai contour, tiré de Natural Earth : cliquer n'importe où dedans vaut le score plein. `npm run countries` reconstruit `catalog/countries.json`.
- Le classement a un onglet "Par thème" : les joueurs y sont rangés par moyenne de points par lieu, à partir de 5 lieux joués dans le thème.
- Un onglet "Mes stats" montre la moyenne du joueur sur 100, une barre par thème comparée à la moyenne de tous les joueurs, et le détail par type de lieu. L'écran de résultat y mène par le bouton "Voir mes stats".

### Modifié

- Une partie est dosée par thème : 5 villes, 2 pays, 2 monuments ou sites, 1 lieu de nature. Avant, le type de lieu ne comptait pas : d'après la composition du catalogue, une partie comptait en moyenne 4 villes, presque jamais de pays, et 5 ou 6 monuments, sites classés, parcs, montagnes ou îles. Le dosage par niveau ne change pas : 4 lieux connus, 4 moyens, 2 difficiles. Les parties déjà tirées gardent leurs lieux.
- Pour un lieu au contour réel manqué (pays, lac, île), le trait rejoint le point le plus proche du bord, et la distance affichée est celle-là, suivie de "du bord". Elle était mesurée jusqu'au centre, alors que le score dépendait déjà du bord. Une punaise posée dans le contour n'a plus de trait et affiche "dans la zone".
- Hors d'un pays, le score baisse deux fois plus vite que pour un autre lieu : il reste 37 points sur 100 à 500 km de la frontière.
- La mesure `revelation_prete` change de sens. Elle s'arrête quand le cadrage est posé et que les tuiles sont là, sans attendre la fin de l'animation. Elle comprend le déplacement de la carte, qui dure maintenant de 0,75 à 1,4 seconde selon la distance, contre 0,7 seconde avant.

### Corrigé

- Un point situé à la même latitude qu'un lieu au contour réel, de l'autre côté du globe, pouvait compter comme intérieur à ce contour. Le défaut n'avait pas d'effet sur les petits lieux du catalogue. Il en aurait eu sur un pays large comme la Russie.

## [0.4.0] - 2026-11-30

### Ajouté

- La carte montre ses éléments dès la vue du monde, sans zoomer. Les grandes villes y sont des points, et les villes moyennes puis petites entrent à mesure qu'on approche. Avant, les aires urbaines n'apparaissaient qu'au zoom 4.
- Un halo d'eau claire entoure les îles isolées, trop petites pour se voir de loin : Açores, Canaries, Maldives, îles du Pacifique. Les halos d'un archipel se fondent en une seule forme, et s'effacent quand on approche.
- Ces villes et ces îles viennent de Natural Earth, domaine public. Elles sont les mêmes tous les jours et ne disent rien des lieux de la partie. Les deux fichiers pèsent 68 Ko compressés. `npm run world` les reconstruit.
- Dès qu'un joueur est reconnu, la page demande ces deux fichiers et les tuiles de la vue du monde, sans attendre que la carte existe. Les tuiles du zoom suivant partent ensuite, sauf pour un joueur qui économise ses données.

### Modifié

- Sur la page d'accueil, le hublot garde la couleur de la mer tant que la carte n'a pas fini son premier dessin. Il montrait un rond uni couleur de terre.

## [0.3.2] - 2026-11-29

### Corrigé

- Un test échouait environ une fois sur 400 sans raison : il cherchait le morceau "203" dans une empreinte de visiteur tirée au hasard.

### Modifié

- Les deux premières pages changent de nom. La page où l'on se connecte ou choisit un pseudo est la page de connexion. Le sas qui reçoit un joueur connu, avec la carte derrière son hublot, est la page d'accueil.
- Les mesures suivent : `rum_vue` écrit `nom=connexion` pour la page de connexion et `nom=accueil` pour la page d'accueil. Jusqu'à la 0.3.1, `accueil` désignait la page de connexion et `depart` la page d'accueil. Les lignes déjà écrites gardent leur ancien nom.

## [0.3.1] - 2026-11-29

### Corrigé

- Un invité qui vient de choisir son pseudo arrive lui aussi dans le sas. En 0.3.0, sa partie commençait dès l'appui sur "Jouer", sans lui laisser choisir son moment.

## [0.3.0] - 2026-11-29

### Ajouté

- Un sas avant la partie. Un joueur connecté qui arrive sur le site voit le numéro de la partie du jour, sa date et un bouton "Commencer la partie". Avant, le premier lieu s'affichait dès l'arrivée et ses 30 secondes couraient déjà. Le sas propose "Reprendre la partie" à un joueur qui revient entre deux lieux, et prévient quand un lieu resté ouvert trop longtemps vaut zéro. Il dit aussi combien de joueurs ont terminé la partie du jour et qui mène.
- Dans le sas, un hublot rond montre la carte du jeu, qui fait le tour du monde en deux minutes. À l'appui, le hublot s'ouvre sur toute la page, puis le premier lieu arrive. Le chrono ne démarre qu'après l'ouverture. La carte se charge pendant l'attente, et plus pendant les 30 secondes du premier lieu.
- Le sas propose aussi "Jouer une partie d'essai", la même que sur l'écran de résultat : 10 autres lieux, hors classement, pour s'échauffer avant la partie du jour. À la fin, "Revenir à la partie du jour" ramène dans le sas.
- Une page rechargée en plein lieu retourne droit à la partie. Le chrono court, le sas ne s'interpose pas.

### Modifié

- À minuit, la nouvelle partie attend dans le sas. Avant, elle s'ouvrait seule à la place du résultat de la veille, et un onglet resté ouvert pouvait perdre le premier lieu du lendemain.

### Corrigé

- Deux mesures prises dans le navigateur comptaient l'absence du joueur. Le 28 novembre, une révélation a été mesurée à 53 secondes et un envoi de réponse à 15,9 secondes. Le joueur avait quitté le jeu, et le compte à rebours avait répondu à sa place. Une durée n'est plus gardée que si l'onglet est resté au premier plan du début à la fin. La règle vaut pour les temps du jeu et pour les appels au serveur, qui n'avaient aucune protection.

## [0.2.7] - 2026-11-29

### Corrigé

- Chaque mise en ligne laissait sur le NUC l'image Docker de sa version et son cache de construction : dix versions en deux jours ont pris 3,5 Go. Après une mise en ligne réussie, le script ne garde plus que l'image en service et la précédente, qui sert au retour arrière, et supprime le cache de construction de plus de trois jours. Les images du jeu portent une marque : celles des autres services ne sont jamais touchées.

## [0.2.6] - 2026-11-28

### Corrigé

- La carte ne suivait pas sur un réseau faible. Un joueur sur iPhone a attendu sa carte pendant le lieu "Libreville", et a mis 18,6 secondes à répondre contre 5 à 6 pour les autres. Chaque tuile transportait le nom de toutes les villes et de tous les lieux, que le jeu n'affiche jamais : cette couche pesait 60 à 97 % de la tuile. Le serveur ne garde plus que les couches que le jeu dessine. Une tuile du zoom 2 passe de 724 Ko à 37 Ko, et le trajet de la vue du monde jusqu'au Gabon d'environ 2,8 Mo à 0,3 Mo.
- Les tuiles déjà en cache sur le serveur sont allégées une fois, au premier démarrage de cette version.
- Un appel au serveur passe devant les tuiles en attente. Sur un réseau lent, une réponse ne patiente plus derrière le chargement de la carte.

### Ajouté

- Mesure `carte_a_jour` : pour chaque lieu, le pire délai entre un geste du joueur sur la carte et la carte entièrement redessinée.

### Modifié

- Les noms des lieux ne voyagent plus jusqu'au navigateur. Ils n'étaient pas affichés, mais un joueur curieux pouvait les lire dans les tuiles.

## [0.2.5] - 2026-11-28

### Corrigé

- Le formulaire de pseudo ne part plus en double. Sur un réseau lent, le bouton "Jouer" restait actif et muet pendant l'envoi, et un joueur a appuyé deux fois : le serveur a reçu deux inscriptions à 20 ms d'écart. Pendant l'envoi, le bouton est maintenant grisé et affiche "Un instant…". Le formulaire "Changer le pseudo" reçoit la même protection.
- Quand le réseau est coupé, le jeu affiche "Connexion impossible. Vérifie ton réseau, puis réessaie." à la place du message du navigateur, "Load failed" sur iPhone.

## [0.2.4] - 2026-11-28

### Ajouté

- Mesures prises dans le navigateur du joueur. La page relève les indicateurs standard du navigateur, la durée de chaque appel au serveur, le temps que met la carte à s'afficher, le temps passé sur chaque écran et les blocages de plus de 50 ms. Elle les envoie par lots à `/api/rum`. Le serveur les contrôle et les écrit dans le journal, en lignes `rum_session`, `rum_vital`, `rum_api`, `rum_temps`, `rum_vue` et `rum_tache`.
- Ces mesures ne vont ni en base ni vers un autre site. Une visite porte un identifiant tiré au hasard, gardé en mémoire jusqu'à la fermeture de l'onglet.

### Modifié

- La sortie Docker du jeu est plafonnée à 3 fichiers de 10 Mo.
- La section "Comptes" du README ne décrit plus la création des identifiants chez chaque fournisseur.

## [0.2.3] - 2026-11-28

### Ajouté

- Mise en ligne automatique. Pousser une étiquette de version lance les tests et la construction de l'image sur GitHub. En cas de succès, la branche `en-ligne` avance, et le NUC, qui la surveille toutes les 2 minutes, se met à jour seul : copie de la base, construction, bascule, contrôle de santé, retour à l'image précédente si le contrôle échoue.
- Les tests et la construction de l'image tournent aussi à chaque envoi sur `main`.
- Une mise en ligne réussie apparaît dans le journal de la page de suivi.

## [0.2.2] - 2026-11-27

### Ajouté

- Journal du serveur : une ligne par requête et par action de joueur, au format `clé=valeur`. Elle se lit avec `docker logs piunaise` sur le NUC.
- Suivi des joueurs, enregistré dans la table `events` : visite, inscription, connexion, début de partie, lieu affiché, réponse avec son écart et ses points, fin de partie, classement ouvert, résultat copié, erreur de la page, erreur du serveur.
- Page de suivi pour l'admin, ouverte par "Voir le suivi des joueurs" sur `/admin` : chiffres des 14 derniers jours, détail des lieux du jour, journal filtrable par événement et par pseudo.
- Commande `npm run journal` pour lire le suivi depuis un terminal.
- Onglet "Joueurs" dans la page de suivi : la liste des fiches, et la fusion de deux fiches d'un même joueur. La fusion montre d'abord ce qu'elle reprend et ce qu'elle perd, puis demande une confirmation.
- Le suivi ne garde aucune adresse IP. Les visiteurs sans compte sont comptés par une empreinte qui change chaque jour. Les événements de plus de 180 jours sont supprimés.

### Corrigé

- Une partie d'essai n'est plus transmise quand un invité rejoint un compte. Sa clé porte le numéro de l'invité, donc le compte ne pouvait pas la rouvrir.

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
