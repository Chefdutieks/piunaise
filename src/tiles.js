// Cache disque des tuiles de carte. La première demande d'une tuile la
// télécharge chez le fournisseur, les suivantes sont servies depuis le disque.
//
// Une tuile du fournisseur contient tout ce qu'une carte peut dessiner, dont
// le nom de chaque ville et de chaque lieu. Le jeu ne les affiche jamais,
// puisqu'il s'agit de les deviner, et cette seule couche pèse 60 à 97 % de la
// tuile. Le serveur ne garde donc que les couches que le jeu dessine : une
// tuile du zoom 2 passe de 724 Ko à 37 Ko. Sur un téléphone au réseau faible,
// c'est la différence entre une carte qui suit le doigt et une carte figée.

import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { config } from './config.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

// ---- Allègement ----------------------------------------------------------

// Couches que le style du jeu dessine : les "source-layer" de gameStyle(),
// dans public/app.js. Un test vérifie que les deux listes concordent.
export const TILE_LAYERS = new Set(['boundary', 'building', 'landcover', 'landuse', 'park', 'transportation', 'water', 'waterway']);

// Entier de taille variable du format protobuf : 7 bits par octet, le bit de
// poids fort dit s'il en reste. Renvoie [valeur, position suivante].
function readVarint(buf, pos) {
  let value = 0;
  for (let shift = 0; shift < 56; shift += 7) {
    if (pos >= buf.length) throw new RangeError('tuile tronquée');
    const byte = buf[pos++];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [value, pos];
  }
  throw new RangeError('entier trop long');
}

// Nom d'une couche : son champ n°1. Les autres champs sont sautés.
function layerName(layer) {
  let pos = 0;
  while (pos < layer.length) {
    let key;
    [key, pos] = readVarint(layer, pos);
    const wire = key % 8;
    if (wire === 0) [, pos] = readVarint(layer, pos);
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      let length;
      [length, pos] = readVarint(layer, pos);
      if (pos + length > layer.length) throw new RangeError('couche tronquée');
      if (Math.floor(key / 8) === 1) return layer.subarray(pos, pos + length).toString('utf8');
      pos += length;
    } else throw new RangeError('champ inconnu');
  }
  return '';
}

// Retire d'une tuile décompressée les couches que le jeu ne dessine pas.
//
// Une tuile est une suite de champs n°3, un par couche. La géométrie n'est
// pas décodée : chaque couche gardée est recopiée telle quelle. Une tuile
// dont la forme surprend est renvoyée intacte, car une carte trop lourde
// vaut mieux qu'une carte cassée.
export function slimTile(raw, keep = TILE_LAYERS) {
  try {
    const kept = [];
    let dropped = false;
    let pos = 0;
    while (pos < raw.length) {
      const start = pos;
      let key;
      let length;
      [key, pos] = readVarint(raw, pos);
      if (key % 8 !== 2) return raw;
      [length, pos] = readVarint(raw, pos);
      const end = pos + length;
      if (end > raw.length) return raw;
      if (Math.floor(key / 8) === 3 && !keep.has(layerName(raw.subarray(pos, end)))) dropped = true;
      else kept.push(raw.subarray(start, end));
      pos = end;
    }
    return dropped ? Buffer.concat(kept) : raw;
  } catch {
    return raw;
  }
}

const isGzip = (buffer) => buffer[0] === 0x1f && buffer[1] === 0x8b;

// Tuile telle qu'elle arrive ou telle qu'elle est sur le disque, compressée
// ou non : renvoie la tuile allégée et compressée, ou un tampon vide s'il
// n'y reste rien à dessiner. Le même tampon revient s'il n'y a rien à retirer.
async function slimGzip(buffer) {
  if (buffer.length === 0) return buffer;
  const packed = isGzip(buffer);
  const plain = packed ? await gunzipAsync(buffer) : buffer;
  const slim = slimTile(plain);
  if (slim.length === 0) return Buffer.alloc(0);
  return slim === plain && packed ? buffer : gzipAsync(slim);
}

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

// Place prise sur le disque : un fichier occupe au moins un bloc, même vide.
// Compter les octets seuls laissait des millions de tuiles vides (pleine mer)
// remplir le disque sans jamais toucher le plafond du cache.
const DISK_BLOCK = 4096;
const diskCost = (bytes) => Math.max(1, Math.ceil(bytes / DISK_BLOCK)) * DISK_BLOCK;

// Téléchargements menés de front chez le fournisseur, et demandes qui
// peuvent attendre leur tour. Au-delà, la tuile est refusée : le serveur ne
// sert pas de relais à qui lui demande toute la planète.
const MAX_DOWNLOADS = 6;
const MAX_WAITING = 60;
let downloading = 0;
const waiting = [];

async function withSlot(task) {
  if (downloading >= MAX_DOWNLOADS) {
    if (waiting.length >= MAX_WAITING) throw Object.assign(new Error('Trop de tuiles demandées à la fois.'), { status: 503 });
    await new Promise((resolve) => { waiting.push(resolve); });
  }
  downloading += 1;
  try {
    return await task();
  } finally {
    downloading -= 1;
    waiting.shift()?.();
  }
}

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
    // Un fichier renommé pendant la lecture (écriture d'une tuile en cours)
    // ne compte pas, et n'interrompt pas le calcul.
    total += entry.isDirectory() ? await folderSize(path) : await stat(path).then((info) => diskCost(info.size), () => 0);
  }
  return total;
}

// Les tuiles gardées avant l'allègement sont entières. Elles sont réécrites
// une fois, au premier démarrage de cette version. Ce fichier témoin dit que
// c'est fait. Tant qu'il manque, une tuile lue sur le disque est allégée au
// passage, pour qu'aucun joueur ne reçoive une tuile entière entre-temps.
const SLIM_MARKER = join(cacheDir, '.allegees');
let slimOnDisk = false;

async function* cachedTiles(dir) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* cachedTiles(path);
    else if (entry.name.endsWith('.pbf.gz')) yield path;
  }
}

async function writeAtomic(path, buffer) {
  // Écriture puis renommage : un lecteur ne voit jamais un fichier partiel.
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, buffer);
  await rename(tmp, path);
}

// Renvoie le nombre de tuiles réécrites. Interrompue, la passe reprend au
// démarrage suivant : alléger une tuile déjà allégée ne change rien.
async function slimCache() {
  try {
    await stat(SLIM_MARKER);
    slimOnDisk = true;
    return 0;
  } catch {
    // Pas de témoin : la passe est à faire.
  }
  let rewritten = 0;
  for await (const path of cachedTiles(cacheDir)) {
    try {
      const before = await readFile(path);
      const after = await slimGzip(before);
      if (after !== before) {
        await writeAtomic(path, after);
        rewritten += 1;
      }
    } catch (err) {
      console.error(`cache de tuiles : ${path} non allégée (${err.message})`);
    }
  }
  await mkdir(cacheDir, { recursive: true });
  await writeFile(SLIM_MARKER, new Date().toISOString());
  slimOnDisk = true;
  return rewritten;
}

// Renvoie { bytes, rewritten } : la taille du cache, et le nombre de tuiles
// allégées pendant ce démarrage.
export async function initTileCache() {
  const rewritten = await slimCache();
  cachedBytes = await folderSize(cacheDir);
  return { bytes: cachedBytes, rewritten };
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
  return slimGzip(Buffer.from(await res.arrayBuffer()));
}

async function store(path, buffer) {
  // Cache plein : la tuile est servie mais pas gardée.
  if (cachedBytes + diskCost(buffer.length) > config.tiles.cacheMaxBytes) return;
  await mkdir(dirname(path), { recursive: true });
  await writeAtomic(path, buffer);
  cachedBytes += diskCost(buffer.length);
}

// Renvoie { buffer, cached } ou lève une erreur avec un champ status.
// beforeFetch est appelée quand la tuile n'est pas sur le disque, avant de la
// demander au fournisseur : l'appelant y pose sa limite, et lève pour refuser.
export async function getTile(z, x, y, beforeFetch = null) {
  const valid = Number.isInteger(z) && Number.isInteger(x) && Number.isInteger(y)
    && z >= 0 && z <= MAX_TILE_ZOOM && x >= 0 && y >= 0 && x < 2 ** z && y < 2 ** z;
  if (!valid) throw Object.assign(new Error('Tuile invalide.'), { status: 400 });

  const path = join(cacheDir, String(z), String(x), `${y}.pbf.gz`);
  try {
    const stored = await readFile(path);
    return { buffer: slimOnDisk ? stored : await slimGzip(stored), cached: true };
  } catch {
    // Absente du cache, ou illisible : on la télécharge.
  }

  beforeFetch?.();
  const key = `${z}/${x}/${y}`;
  if (!inFlight.has(key)) {
    const task = withSlot(() => download(z, x, y))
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
    // 503 quand la file est pleine, 502 quand le fournisseur a échoué.
    throw Object.assign(new Error(err.message), { status: err.status ?? 502 });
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
