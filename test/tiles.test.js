// Tests de l'allègement des tuiles de carte, sur un cache temporaire et sans
// réseau : les tuiles sont fabriquées ici, au format protobuf des tuiles
// vectorielles.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(join(tmpdir(), 'punaise-tuiles-'));
process.env.DATA_DIR = dataDir;

const { getTile, initTileCache, slimTile, TILE_LAYERS } = await import('../src/tiles.js');

after(() => rmSync(dataDir, { recursive: true, force: true }));

// ---- Fabrique de tuiles ---------------------------------------------------

function varint(value) {
  const bytes = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte += 128;
    bytes.push(byte);
  } while (rest > 0);
  return Buffer.from(bytes);
}

// Champ "longueur puis contenu" (type 2), comme une couche ou un nom.
const field = (number, content) => Buffer.concat([varint(number * 8 + 2), varint(content.length), content]);
// Champ entier (type 0), comme le numéro de version d'une couche.
const intField = (number, value) => Buffer.concat([varint(number * 8), varint(value)]);

// Une couche : son nom, des données opaques, son étendue. Certains
// encodeurs écrivent le numéro de version avant le nom.
function layer(name, { size = 60, versionFirst = false } = {}) {
  return field(3, Buffer.concat([
    ...(versionFirst ? [intField(15, 2)] : []),
    field(1, Buffer.from(name, 'utf8')),
    field(2, Buffer.alloc(size, name.length)),
    intField(5, 4096),
    ...(versionFirst ? [] : [intField(15, 2)]),
  ]));
}

const water = layer('water');
const boundary = layer('boundary', { versionFirst: true });
const place = layer('place', { size: 5000 });
const waterName = layer('water_name', { size: 300, versionFirst: true });

// ---- Allègement d'une tuile ----------------------------------------------

test('seules les couches que le jeu dessine sont gardées, dans l\'ordre et à l\'octet près', () => {
  const slim = slimTile(Buffer.concat([place, water, waterName, boundary]));
  assert.deepEqual(slim, Buffer.concat([water, boundary]));
});

test('une tuile sans couche inutile revient telle quelle, sans copie', () => {
  const tile = Buffer.concat([water, boundary]);
  assert.equal(slimTile(tile), tile);
});

test('une tuile qui ne porte que des noms de lieux devient vide', () => {
  assert.equal(slimTile(Buffer.concat([place, waterName])).length, 0);
});

test('une tuile vide reste vide', () => {
  assert.equal(slimTile(Buffer.alloc(0)).length, 0);
});

test('une tuile à la forme inattendue est rendue intacte plutôt que cassée', () => {
  const good = Buffer.concat([place, water]);
  for (const odd of [
    good.subarray(0, good.length - 7),                         // tronquée
    Buffer.concat([intField(9, 3), water]),                    // champ qui n'est pas une couche, d'un autre type
    Buffer.from([0x1a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]), // longueur démesurée
    field(3, Buffer.from([0x0f, 0x01])),                       // couche au champ de type inconnu
    Buffer.from('ceci n\'est pas une tuile'),
  ]) {
    assert.equal(slimTile(odd), odd);
  }
});

test('un champ inconnu de type "longueur puis contenu" est conservé', () => {
  const extension = field(16, Buffer.from('extension'));
  assert.deepEqual(slimTile(Buffer.concat([extension, place, water])), Buffer.concat([extension, water]));
});

// ---- Accord avec le style de la carte -------------------------------------

test('les couches gardées sont exactement celles du style du jeu', () => {
  const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const start = app.indexOf('function gameStyle()');
  const style = app.slice(start, app.indexOf('\n}\n', start));
  const drawn = new Set([...style.matchAll(/\b(?:fill|line)\('[\w-]+', '([a-z_]+)'/g)].map((match) => match[1]));
  assert.ok(drawn.size >= 5, 'aucune couche lue dans gameStyle() : le test ne sait plus lire le style');
  assert.deepEqual([...drawn].sort(), [...TILE_LAYERS].sort());
});

// ---- Cache sur disque -----------------------------------------------------

test('les tuiles déjà en cache sont allégées une fois, au démarrage', async () => {
  const full = join(dataDir, 'tiles', '2', '2', '1.pbf.gz');
  const lean = join(dataDir, 'tiles', '3', '4', '3.pbf.gz');
  const ocean = join(dataDir, 'tiles', '9', '1', '1.pbf.gz');
  for (const path of [full, lean, ocean]) mkdirSync(dirname(path), { recursive: true });
  writeFileSync(full, gzipSync(Buffer.concat([place, water, boundary])));
  writeFileSync(lean, gzipSync(Buffer.concat([water])));
  // Tuile vide gardée par une version précédente : pleine mer à fort zoom.
  writeFileSync(ocean, Buffer.alloc(0));
  const leanBefore = readFileSync(lean);

  const first = await initTileCache();
  assert.equal(first.rewritten, 1);
  assert.deepEqual(gunzipSync(readFileSync(full)), Buffer.concat([water, boundary]));
  assert.deepEqual(readFileSync(lean), leanBefore);
  assert.equal(readFileSync(ocean).length, 0);
  assert.ok(existsSync(join(dataDir, 'tiles', '.allegees')));
  assert.ok(readFileSync(full).length < gzipSync(Buffer.concat([place, water, boundary])).length, 'la tuile allégée pèse moins que l\'originale');
  // La taille du cache compte la place prise sur le disque : un bloc au moins
  // par fichier, tuile vide comprise.
  assert.equal(first.bytes % 4096, 0);
  assert.ok(first.bytes >= 3 * 4096, 'la tuile vide de pleine mer compte pour un bloc');

  // Le témoin est là : le démarrage suivant ne relit pas tout le cache.
  assert.equal((await initTileCache()).rewritten, 0);

  const served = await getTile(2, 2, 1);
  assert.equal(served.cached, true);
  assert.deepEqual(gunzipSync(served.buffer), Buffer.concat([water, boundary]));
});

test('une tuile hors de la grille est refusée avant tout accès au disque', async () => {
  await assert.rejects(() => getTile(2, 9, 0), { status: 400 });
  await assert.rejects(() => getTile(15, 0, 0), { status: 400 });
});
