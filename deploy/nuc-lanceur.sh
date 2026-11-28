#!/usr/bin/env bash
# Lancé par cron toutes les 2 minutes sur le NUC. Installé une fois dans
# ~/.local/bin/piunaise-deploiement, il ne change plus ensuite.
#
# Il va chercher la branche "en-ligne" sur GitHub, sans identifiant puisque
# le dépôt est public, puis exécute le script de mise à jour tel qu'il est
# dans cette branche. Le script de mise à jour suit donc les versions du jeu,
# sans réinstallation.
#
# Installation :
#   install -D -m 755 deploy/nuc-lanceur.sh ~/.local/bin/piunaise-deploiement
#   (crontab -l 2>/dev/null; echo '*/2 * * * * $HOME/.local/bin/piunaise-deploiement') | crontab -

export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
stack=/opt/stacks/piunaise
etat="$stack/data/deploiement"

# Une seule mise à jour à la fois : un passage qui en trouve une autre en
# cours s'arrête sans rien faire.
exec 9> /tmp/piunaise-deploiement.verrou
flock -n 9 || exit 0

cd "$stack" || exit 0
mkdir -p "$etat"
# GitHub injoignable ou branche pas encore créée : on réessaiera dans 2 minutes.
git fetch -q origin '+refs/heads/en-ligne:refs/remotes/origin/en-ligne' 2>/dev/null || exit 0
git cat-file -e origin/en-ligne:deploy/nuc-deploy.sh 2>/dev/null || exit 0
git show origin/en-ligne:deploy/nuc-deploy.sh | bash >> "$etat/journal.log" 2>&1
