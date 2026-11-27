# Image du jeu. Le serveur n'a aucune dépendance à compiler : npm installe
# seulement la carte MapLibre et la police, servies telles quelles.
FROM node:26-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY src ./src
COPY public ./public
COPY catalog ./catalog
# Lecture du suivi des joueurs depuis un terminal : docker exec piunaise node scripts/journal.mjs
COPY scripts/journal.mjs ./scripts/journal.mjs

# La base et le cache de tuiles vivent dans un volume, hors de l'image.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

ENV HOST=0.0.0.0 PORT=4173 DATA_DIR=/app/data
EXPOSE 4173
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4173/healthz || exit 1

CMD ["node", "server.js"]
