#!/usr/bin/env bash
# Met le NUC à la version que GitHub a validée.
#
# Lancé toutes les 2 minutes par deploy/nuc-lanceur.sh. La cible est la
# branche "en-ligne", que le workflow GitHub ne fait avancer qu'après des
# tests réussis et une image qui démarre. Si le NUC y est déjà, rien ne se
# passe et rien n'est écrit.
#
# Une mise à jour : attendre qu'aucun joueur n'ait un lieu ouvert, copier la
# base, construire l'image, basculer, contrôler la santé et le numéro de
# version. Un contrôle raté remet l'image précédente. Une mise à jour réussie
# se termine par un ménage des images des versions plus anciennes.
#
# Dossier d'état, dans data/deploiement :
#   journal.log   ce que ce script a fait
#   sauvegardes/  la base avant chaque mise à jour, 10 copies gardées
#   pause         s'il existe, aucune mise à jour (touch pour créer, rm pour reprendre)
#   echec         commit dont la mise à jour a échoué : il n'est pas retenté
#
# Essai à blanc : ESSAI=1 n'écrit rien, CIBLE=<commit> vise un autre commit.

main() {
  set -euo pipefail
  export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"

  local stack=/opt/stacks/piunaise
  local etat="$stack/data/deploiement"
  local essai="${ESSAI:-0}"
  cd "$stack"

  note() { echo "$(date '+%F %T') $*"; }
  version_de() { git show "$1:package.json" | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -1; }

  local cible actuel
  cible=$(git rev-parse --verify -q "${CIBLE:-refs/remotes/origin/en-ligne}^{commit}") || exit 0
  actuel=$(git rev-parse HEAD)
  [ "$cible" = "$actuel" ] && exit 0
  [ -e "$etat/pause" ] && exit 0
  [ -f "$etat/echec" ] && [ "$(cat "$etat/echec")" = "$cible" ] && exit 0

  local version avant
  version=$(version_de "$cible")
  avant=$(version_de "$actuel")
  note "mise à jour $avant -> $version (commit ${cible:0:7})"

  if [ "$essai" = 1 ]; then
    note "essai à blanc : rien n'est modifié"
    note "  joueurs avec un lieu ouvert : $(joueurs_en_cours)"
    note "  copie de la base prévue : $etat/sauvegardes/avant-$version-$(date '+%Y%m%d-%H%M%S').db"
    note "  puis : git checkout ${cible:0:7}, docker compose build, docker compose up -d, contrôle de /healthz"
    exit 0
  fi

  mkdir -p "$etat/sauvegardes"

  # Un redémarrage dure quelques secondes, mais le chrono d'un lieu tourne
  # côté serveur : un joueur en plein lieu pourrait perdre ses points.
  local essais
  for essais in $(seq 1 15); do
    [ "$(joueurs_en_cours)" = 0 ] && break
    [ "$essais" = 15 ] && note "des joueurs sont encore en jeu après 5 minutes : mise à jour quand même"
    sleep 20
  done

  if [ -f "$stack/data/punaise.db" ]; then
    local copie="avant-$version-$(date '+%Y%m%d-%H%M%S').db"
    docker exec piunaise node -e "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync('/app/data/punaise.db').exec(\"VACUUM INTO '/app/data/deploiement/sauvegardes/$copie'\");"
    note "base copiée : sauvegardes/$copie"
    # Les 10 copies les plus récentes restent, les autres partent.
    ls -1t "$etat/sauvegardes"/*.db 2>/dev/null | tail -n +11 | xargs -r rm -f
  fi

  docker tag piunaise:local piunaise:precedente
  git checkout -q "$cible"

  if ! docker compose build -q > /dev/null 2>"$etat/construction.log"; then
    git checkout -q "$actuel"
    echo "$cible" > "$etat/echec"
    note "ÉCHEC : l'image ne se construit pas, le service reste en $avant (détail dans construction.log)"
    exit 1
  fi

  docker compose up -d > /dev/null 2>&1
  if sain "$version"; then
    docker tag piunaise:local "piunaise:$version"
    rm -f "$etat/echec"
    note "en ligne : $version"
    # Un ménage qui échoue ne remet pas en cause une mise en ligne réussie.
    menage "$version" "$avant" || true
    # La mise en ligne apparaît dans le journal de suivi de la page admin.
    docker exec piunaise node --input-type=module -e "import { track } from './src/events.js'; import { db } from './src/db.js'; await track('mise_en_ligne', {}, { version: '$version', avant: '$avant' }); await db.close();" > /dev/null 2>&1 || true
    exit 0
  fi

  note "ÉCHEC : la version $version ne répond pas correctement, retour à $avant"
  docker tag piunaise:precedente piunaise:local
  git checkout -q "$actuel"
  docker compose up -d > /dev/null 2>&1
  echo "$cible" > "$etat/echec"
  if sain "$avant"; then
    note "retour fait : le service tourne en $avant"
  else
    note "ALERTE : le service ne répond pas non plus en $avant, intervention nécessaire"
  fi
  exit 1
}

# Ne garde que deux images du jeu : celle en service et la précédente, qui
# sert au retour arrière. Sans ce ménage, chaque version laissait son image
# et son cache de construction : dix versions en deux jours ont pris 3,5 Go.
# Seules les images du jeu sont visées, jamais celles des autres services.
menage() {
  local garder=" local precedente $1 $2 " etiquette
  for etiquette in $(docker images piunaise --format '{{.Tag}}'); do
    case "$garder" in
      *" $etiquette "*) ;;
      *) docker rmi "piunaise:$etiquette" > /dev/null 2>&1 || true ;;
    esac
  done
  # Images du jeu restées sans étiquette, reconnues à leur marque (voir
  # docker-compose.yml), puis cache de construction de plus de trois jours.
  docker image prune -f --filter 'label=app.piunaise.role=jeu' > /dev/null 2>&1 || true
  docker builder prune -f --filter 'until=72h' > /dev/null 2>&1 || true
}

# Nombre de joueurs dont un lieu s'est affiché il y a moins de 35 secondes.
joueurs_en_cours() {
  docker exec piunaise node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('/app/data/punaise.db', { readOnly: true }); console.log(db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM progress WHERE shown_at > ?').get(Date.now() - 35000).n);" 2>/dev/null || echo 0
}

# Vrai quand le conteneur est sain et que /healthz annonce la version attendue.
sain() {
  local attendue="$1" essai
  for essai in $(seq 1 40); do
    if [ "$(docker inspect -f '{{.State.Health.Status}}' piunaise 2>/dev/null)" = healthy ] \
      && curl -fsS -m 3 http://127.0.0.1:4173/healthz 2>/dev/null | grep -q "\"version\":\"$attendue\""; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# Tout le script est lu avant d'être exécuté : il est fourni par git sur
# l'entrée standard, et il change lui-même le code sur le disque.
main "$@"
