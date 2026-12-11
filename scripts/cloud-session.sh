#!/usr/bin/env bash
# Prépare une session Claude Code dans le cloud (claude.ai/code ou `claude --cloud`).
# Lancé par le hook SessionStart de .claude/settings.json. Sur un poste, il ne fait rien.
set -euo pipefail

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/..}"

# L'image du cloud démarre sur Node 22 et range Node 24 dans /opt/node24.
# Le jeu lit SQLite par node:sqlite : il lui faut Node 24.
if [ -x /opt/node24/bin/node ]; then
  export PATH="/opt/node24/bin:$PATH"
  # Les commandes de la session héritent de ce PATH par ce fichier.
  if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
    echo 'export PATH="/opt/node24/bin:$PATH"' >> "$CLAUDE_ENV_FILE"
  fi
fi
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 24 ]; then
  echo "Node $major trouvé, le jeu demande Node 24 ou plus récent." >&2
  exit 1
fi

# Configuration de développement : le modèle du dépôt, avec la connexion de test.
if [ ! -f .env ]; then
  sed -e 's/^DEV_LOGIN=0$/DEV_LOGIN=1/' \
      -e 's/^ADMIN_EMAILS=$/ADMIN_EMAILS=admin@punaise.test/' \
      .env.example > .env
fi

# Dépendances, réinstallées seulement quand package-lock.json change.
stamp=node_modules/.lock.sha256
sum=$(node -p "require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('package-lock.json')).digest('hex')")
if [ "$(cat "$stamp" 2>/dev/null || true)" != "$sum" ]; then
  npm ci --no-audit --no-fund --update-notifier=false --loglevel=error > /dev/null
  echo "$sum" > "$stamp"
fi

# Les commits portent l'adresse noreply de GitHub, jamais une adresse personnelle.
git config user.name "Chefdutieks"
git config user.email "159283887+Chefdutieks@users.noreply.github.com"

echo "Session cloud prête : Node $(node -v), dépendances installées, .env de développement en place."
