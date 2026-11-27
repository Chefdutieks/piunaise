// Cache disque des tuiles de carte. La première demande d'une tuile la
// télécharge chez le fournisseur, les suivantes sont servies depuis le disque.

import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { config } from './config.js';

const gzipAsync = promisify(gzip);

// Les tuiles vectorielles s'arrêtent au zoom 14 : au-delà, le navigateur
// agrandit la tuile de niveau 14. Le cache reste donc borné.
export const MAX_TILE_ZOOM = 14;
const BROWSER_MAX_AGE = 30 * 86400;
const TEMPLATE_TTL_MS = 12 * 3600e3;
const USER_AGENT = { 'User-Agent': 'punaise-tile-cache/1.0' };
const cacheDir = join(config.dataDir, 'tiles');

let cachedBytes = 0;
let template = null;
let templateAt = 0;
// Demandes en cours, pour ne pas télécharger deux fois la même tuile.
const inFlight = new Map();

async function folderSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? await folderSize(path) : (await stat(path)).size;
  }
  return total;
}

export async function initTileCache() {
  cachedBytes = await folderSize(cacheDir);
  return cachedBytes;
}

export const tileCacheBytes = () => cachedBytes;

// L'adresse des tuiles contient un numéro de version qui change chaque
// semaine. On la relit dans le TileJSON du fournisseur, deux fois par jour.
async function upstreamTemplate() {
  if (template && Date.now() - templateAt < TEMPLATE_TTL_MS) return template;
  try {
    const res = await fetch(config.tiles.tileJsonUrl, { headers: USER_AGENT, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`TileJSON : ${res.status}`);
    const url = (await res.json()).tiles?.[0];
    if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error('TileJSON sans adresse de tuiles');
    template = url;
    templateAt = Date.now();
  } catch (err) {
    // Fournisseur injoignable : on garde l'ancienne adresse et on réessaie dans une heure.
    if (!template) throw err;
    console.error('adresse des tuiles non rafraîchie :', err.message);
    templateAt = Date.now() - TEMPLATE_TTL_MS + 3600e3;
  }
  return template;
}

// Renvoie la tuile compressée en gzip, ou un tampon vide si elle n'existe pas.
async function download(z, x, y) {
  const url = (await upstreamTemplate()).replace('{z}', z).replace('{x}', x).replace('{y}', y);
  const res = await fetch(url, { headers: USER_AGENT, signal: AbortSignal.timeout(15000) });
  if (res.status === 204 || res.status === 404) return Buffer.alloc(0);
  if (!res.ok) throw new Error(`fournisseur de tuiles : ${res.status}`);
  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.length === 0) return raw;
  const alreadyGzip = raw[0] === 0x1f && raw[1] === 0x8b;
  return alreadyGzip ? raw : gzipAsync(raw);
}

async function store(path, buffer) {
  // Cache plein : la tuile est servie mais pas gardée.
  if (cachedBytes + buffer.length > config.tiles.cacheMaxBytes) return;
  await mkdir(dirname(path), { recursive: true });
  // Écriture puis renommage : un lecteur ne voit jamais un fichier partiel.
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, buffer);
  await rename(tmp, path);
  cachedBytes += buffer.length;
}

// Renvoie { buffer, cached } ou lève une erreur avec un champ status.
export async function getTile(z, x, y) {
  const valid = Number.isInteger(z) && Number.isInteger(x) && Number.isInteger(y)
    && z >= 0 && z <= MAX_TILE_ZOOM && x >= 0 && y >= 0 && x < 2 ** z && y < 2 ** z;
  if (!valid) throw Object.assign(new Error('Tuile invalide.'), { status: 400 });

  const path = join(cacheDir, String(z), String(x), `${y}.pbf.gz`);
  try {
    return { buffer: await readFile(path), cached: true };
  } catch {
    // Absente du cache : on la télécharge.
  }

  const key = `${z}/${x}/${y}`;
  if (!inFlight.has(key)) {
    const task = download(z, x, y)
      .then(async (buffer) => {
        await store(path, buffer).catch((err) => console.error('cache de tuiles :', err.message));
        return buffer;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, task);
  }
  try {
    return { buffer: await inFlight.get(key), cached: false };
  } catch (err) {
    throw Object.assign(new Error(err.message), { status: 502 });
  }
}

// Précharge les tuiles de la vue du monde (zooms 0 à maxZoom), une par une.
// C'est la première image que voit chaque joueur : autant qu'elle soit
// déjà sur disque. 85 tuiles jusqu'au zoom 3, téléchargées une seule fois.
export async function warmTileCache(maxZoom = 3) {
  let fetched = 0;
  for (let z = 0; z <= maxZoom; z++) {
    for (let x = 0; x < 2 ** z; x++) {
      for (let y = 0; y < 2 ** z; y++) {
        try {
          if (!(await getTile(z, x, y)).cached) fetched += 1;
        } catch (err) {
          console.error(`préchargement des tuiles interrompu (${z}/${x}/${y}) :`, err.message);
          return fetched;
        }
      }
    }
  }
  return fetched;
}

export const TILE_HEADERS = {
  'Content-Type': 'application/x-protobuf',
  'Content-Encoding': 'gzip',
  'Cache-Control': `public, max-age=${BROWSER_MAX_AGE}`,
};
