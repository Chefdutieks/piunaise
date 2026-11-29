// Lecture unique de la configuration. Tout vient de l'environnement,
// éventuellement chargé depuis un fichier .env à la racine du projet.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const envFile = join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const port = Number(env.PORT || 4173);
const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
const publicHost = new URL(publicUrl).hostname;
const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(publicHost) || publicHost.endsWith('.localhost');

const list = (value) => (value || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// Clé privée Apple, au format PEM. Elle se donne par un fichier, ou sur une
// ligne dans .env avec ses retours à la ligne écrits \n.
function applePrivateKey() {
  if (env.APPLE_PRIVATE_KEY_FILE) return readFileSync(resolve(env.APPLE_PRIVATE_KEY_FILE), 'utf8');
  return (env.APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
}

// Le numéro de version n'est écrit qu'à un endroit : package.json.
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

export const config = {
  version,
  port,
  host: env.HOST || '127.0.0.1',
  publicUrl,
  secureCookies: publicUrl.startsWith('https://'),
  trustProxy: env.TRUST_PROXY === '1',
  dataDir: resolve(env.DATA_DIR || join(ROOT, 'data')),
  // Adresse d'une base Postgres (Supabase ou autre). Vide : le jeu garde son
  // fichier SQLite dans dataDir.
  databaseUrl: env.DATABASE_URL || '',
  // Certificat de l'autorité qui signe la base, quand elle n'est pas publique.
  databaseCaFile: env.DATABASE_CA_FILE || '',
  timezone: env.GAME_TIMEZONE || 'Europe/Paris',
  // "debug" ajoute au journal les fichiers de la page et les tuiles de carte.
  logLevel: env.LOG_LEVEL === 'debug' ? 'debug' : 'info',
  // Fournisseurs de connexion. Chacun s'active quand ses identifiants sont
  // remplis, et son bouton apparaît alors sur la page de connexion.
  auth: {
    google: { clientId: env.GOOGLE_CLIENT_ID || '', clientSecret: env.GOOGLE_CLIENT_SECRET || '' },
    // Apple n'a pas de secret fixe : le serveur le signe avec la clé privée.
    apple: {
      clientId: env.APPLE_CLIENT_ID || '',
      teamId: env.APPLE_TEAM_ID || '',
      keyId: env.APPLE_KEY_ID || '',
      privateKey: applePrivateKey(),
    },
    microsoft: { clientId: env.MICROSOFT_CLIENT_ID || '', clientSecret: env.MICROSOFT_CLIENT_SECRET || '' },
    discord: { clientId: env.DISCORD_CLIENT_ID || '', clientSecret: env.DISCORD_CLIENT_SECRET || '' },
    facebook: { clientId: env.FACEBOOK_CLIENT_ID || '', clientSecret: env.FACEBOOK_CLIENT_SECRET || '' },
  },
  adminEmails: new Set(list(env.ADMIN_EMAILS)),
  // Connexion simulée, pour tester le parcours "compte Google" en local.
  devLogin: env.DEV_LOGIN === '1',
  tiles: {
    // Tuiles vectorielles au schéma OpenMapTiles. Le jeu les dessine lui-même
    // sans aucun nom de lieu : une étiquette donnerait la réponse.
    tileJsonUrl: env.TILE_JSON_URL || 'https://tiles.openfreemap.org/planet',
    // Carte complète avec étiquettes, chargée seulement sur la page admin.
    adminStyleUrl: env.ADMIN_STYLE_URL || 'https://tiles.openfreemap.org/styles/liberty',
    attribution: env.TILE_ATTRIBUTION
      || '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a>, données <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    cacheMaxBytes: Number(env.TILE_CACHE_MAX_MB || 2000) * 1024 * 1024,
  },
};

// Un fournisseur est actif quand tous ses champs sont remplis.
export const enabledProviders = Object.entries(config.auth)
  .filter(([, fields]) => Object.values(fields).every(Boolean))
  .map(([name]) => name);

if (config.devLogin && !isLocal) {
  throw new Error('DEV_LOGIN=1 est réservé à une adresse locale. Retire-le avant de publier le jeu.');
}
