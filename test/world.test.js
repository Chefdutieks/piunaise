// Ce que la carte montre dès la vue du monde : les villes en points et les
// halos des îles isolées. Ces tests lisent les deux fichiers construits par
// scripts/build-world.mjs et vérifient que la carte et le serveur les
// connaissent.

import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...path) => readFileSync(join(ROOT, ...path), 'utf8');
const world = (name) => JSON.parse(read('public', 'monde', name));
const pointsOf = (collection) => collection.features.flatMap((feature) => feature.geometry.coordinates);
const onEarth = ([lng, lat]) => lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90;

test('villes : des points classés de 1 à 5, sur toute la Terre', () => {
  const cities = world('villes.json');
  assert.equal(cities.type, 'FeatureCollection');
  assert.deepEqual(cities.features.map((f) => f.properties.c).sort(), [1, 2, 3, 4, 5]);
  assert.ok(cities.features.every((f) => f.geometry.type === 'MultiPoint'));
  const points = pointsOf(cities);
  assert.ok(points.length > 5000, `seulement ${points.length} villes`);
  assert.ok(points.every(onEarth), 'une ville est hors de la carte');
  // Les métropoles sont rares, les villes moyennes nombreuses.
  const count = (c) => cities.features.find((f) => f.properties.c === c).geometry.coordinates.length;
  assert.ok(count(5) < count(4) && count(4) < count(3), 'les classes ne suivent pas la taille des villes');
});

test('îles : des points rangés par latitude, chacun avec le rayon de son halo', () => {
  const islands = world('iles.json');
  assert.equal(islands.type, 'FeatureCollection');
  assert.ok(islands.features.every((f) => f.geometry.type === 'MultiPoint' && f.properties.r0 > 0));
  const points = pointsOf(islands);
  assert.ok(points.length > 300, `seulement ${points.length} îles`);
  assert.ok(points.every(onEarth), 'une île est hors de la carte');
  // La carte grossit tout vers les pôles : le rayon en pixels grandit avec
  // la latitude.
  const byLatitude = islands.features
    .map((f) => ({ lat: Math.abs(f.geometry.coordinates[0][1]), r0: f.properties.r0 }))
    .sort((a, b) => a.lat - b.lat);
  assert.ok(byLatitude.at(-1).r0 > byLatitude[0].r0);
});

// Ces fichiers partent vers chaque joueur à son arrivée : ils doivent rester
// plus légers qu'une poignée de tuiles.
test('les deux fichiers restent légers', () => {
  assert.ok(statSync(join(ROOT, 'public', 'monde', 'villes.json')).size < 300 * 1024);
  assert.ok(statSync(join(ROOT, 'public', 'monde', 'iles.json')).size < 60 * 1024);
});

test('la carte dessine les deux fichiers, et le serveur les sert avec une durée de cache', () => {
  const app = read('public', 'app.js');
  assert.match(app, /const WORLD_FILES = \['\/monde\/villes\.json', '\/monde\/iles\.json'\];/);
  assert.match(app, /id: 'villes-monde',\s+type: 'circle',\s+source: 'villes'/);
  assert.match(app, /id: 'halos-iles',\s+type: 'heatmap',\s+source: 'iles'/);
  assert.match(read('server.js'), /prefix: '\/monde\/'.*max-age=86400/);
});

// Le chargement anticipé ne doit rien coûter à un visiteur qui lit la page de
// connexion et repart : il part de l'entrée dans la partie pour un joueur
// reconnu, et du premier geste sur le champ du pseudo pour un visiteur
// (test/first-map.test.js).
test('les premières tuiles et les deux fichiers sont demandés dès que le joueur est reconnu', () => {
  const app = read('public', 'app.js');
  const start = app.indexOf('async function enterDaily(');
  assert.match(app.slice(start, start + 200), /warmMap\(\);/);
  assert.match(app, /\[\.\.\.WORLD_FILES, \.\.\.tilesOfZoom\(0\), \.\.\.tilesOfZoom\(1\)\]/);
  assert.match(app, /navigator\.connection\?\.saveData/, 'le réglage d\'économie de données n\'est pas respecté');
});
