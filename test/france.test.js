// Tests du mode France sur une base temporaire :  node --test test/

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-france-'));
process.env.DATA_DIR = dataDir;

const { db, seedCatalog } = await import('../src/db.js');
const game = await import('../src/game.js');
const france = await import('../src/france.js');
const auth = await import('../src/auth.js');

await seedCatalog();
await france.seedFrance();
const today = game.todayStr();
const catalog = JSON.parse(readFileSync(new URL('../catalog/france.json', import.meta.url), 'utf8'));

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const placesOf = async (date) => db.prepare(`
  SELECT p.id, p.title, p.category, p.tier, p.lat, p.lng FROM france_day_places d JOIN france_places p ON p.id = d.place_id
  WHERE d.date = ? ORDER BY d.idx`).all(date);

// Joue les count premiers lieux de la partie France du jour, dans le mille.
async function play(userId, count = 10) {
  const places = await placesOf(today);
  for (let idx = 0; idx < count; idx++) {
    await france.getFranceState(userId, today);
    await france.submitFrance(userId, today, idx, places[idx].lat, places[idx].lng, { today });
  }
}

test('catalogue France : des lieux de métropole, les 13 régions et 95 départements', () => {
  const [[west, south], [east, north]] = france.FRANCE_FRAME;
  for (const place of catalog.places) {
    assert.ok(place.lng > west && place.lng < east && place.lat > south && place.lat < north, `${place.title} sort du cadre`);
    assert.ok([1, 2, 3].includes(place.tier), `${place.title} n'a pas de niveau`);
  }
  const ids = catalog.places.map((p) => p.ext_id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(catalog.places.filter((p) => p.category === 'region').length, 13);
  assert.equal(catalog.places.filter((p) => p.category === 'departement').length, 95);
  // Paris est une ville : son département ferait doublon, et les monuments de
  // Paris se viseraient en cliquant sur la capitale.
  assert.ok(!catalog.places.some((p) => p.title === 'Paris' && p.category === 'departement'));
  assert.ok(!catalog.places.some((p) => p.title === 'Panthéon' || p.title === 'Stade de France'));
  // Une banlieue se vise en cliquant sur sa grande voisine.
  assert.ok(!catalog.places.some((p) => p.title === 'Villeurbanne'));
});

test('catalogue France : chaque thème a des lieux de chaque niveau', () => {
  const themes = { villes: ['ville'], territoires: ['region', 'departement'] };
  for (const [theme, categories] of Object.entries(themes)) {
    for (const tier of [1, 2, 3]) {
      if (theme === 'territoires' && tier === 1) {
        assert.ok(catalog.places.some((p) => p.category === 'region' && p.tier === 1));
        continue;
      }
      assert.ok(catalog.places.some((p) => categories.includes(p.category) && p.tier === tier), `${theme}, niveau ${tier}`);
    }
  }
});

test('la partie France du jour : 10 lieux dosés, la même pour tous', async () => {
  await france.ensureFranceDay(today);
  const places = await placesOf(today);
  assert.equal(places.length, 10);
  const count = (filter) => places.filter(filter).length;
  assert.equal(count((p) => p.category === 'ville'), 5);
  assert.equal(count((p) => p.category === 'region' || p.category === 'departement'), 2);
  assert.equal(count((p) => p.tier === 1), 4);
  assert.equal(count((p) => p.tier === 2), 4);
  assert.equal(count((p) => p.tier === 3), 2);
  // Relire ne retire rien.
  await france.ensureFranceDay(today);
  assert.deepEqual(await placesOf(today), places);
});

test('la partie France ne crée ni ne change la partie Classique', async () => {
  await france.ensureFranceDay(today);
  const classic = await db.prepare('SELECT COUNT(*) AS n FROM daily_pins WHERE date = ?').get(today);
  assert.equal(classic.n, 0);
});

test('une ville se joue sur le contour de sa commune', () => {
  const cities = catalog.places.filter((p) => p.category === 'ville');
  assert.ok(cities.every((p) => p.shape), 'une ville n\'a pas de contour');
});

test('score : 100 dans la commune, 37 à 100 km de son bord', async () => {
  const lyon = await db.prepare("SELECT * FROM france_places WHERE title = 'Lyon'").get();
  assert.ok(lyon.zone_poly);
  assert.equal(lyon.scale_km, france.SCALE_KM);
  // Place Bellecour et Villeurbanne : l'une est dans Lyon, l'autre non.
  assert.equal(game.outsideZoneKm(lyon, 45.7578, 4.8320), 0);
  assert.ok(game.outsideZoneKm(lyon, 45.7719, 4.8902) > 0);
  // Loin au nord : environ 100 km au-delà du bord de la commune.
  const edge = game.outsideZoneKm(lyon, lyon.lat + 1, lyon.lng);
  assert.ok(Math.abs(game.scoreFor(edge, 0, lyon.scale_km) - Math.round(100 * Math.exp(-edge / 100))) <= 1);
});

test('un département se joue sur son contour', async () => {
  const gironde = await db.prepare("SELECT * FROM france_places WHERE title = 'Gironde'").get();
  assert.ok(gironde.zone_poly);
  // Bordeaux est en Gironde : le score est plein.
  assert.equal(game.outsideZoneKm(gironde, 44.8378, -0.5792), 0);
  // Toulouse est dehors.
  assert.ok(game.outsideZoneKm(gironde, 43.6045, 1.4440) > 50);
});

test('une partie France jouée dans le mille : 1 300 points et un classement à part', async () => {
  const guest = await auth.createGuest('Hexagone');
  const state = await france.getFranceState(guest.id, today);
  assert.equal(state.mode, 'france');
  assert.equal(state.current.idx, 0);
  assert.equal(state.current.subtitle, null);
  assert.deepEqual(state.frame, france.FRANCE_FRAME);
  // Avant la réponse, aucune coordonnée ne part.
  assert.equal(state.current.target, undefined);
  await play(guest.id);
  const done = await france.getFranceState(guest.id, today, { open: false });
  assert.ok(done.finished);
  assert.equal(done.score, 1300);
  assert.equal(done.maxScore, 1300);
  const board = await france.franceBoard(today, guest.id);
  assert.equal(board.rows.find((r) => r.me).score, 1300);
  // Le classement de la partie Classique n'en sait rien.
  const classic = await db.prepare('SELECT COUNT(*) AS n FROM results WHERE user_id = ?').get(guest.id);
  assert.equal(classic.n, 0);
});

test('un lieu jamais ouvert ne se joue pas, un lieu ne se joue qu\'une fois', async () => {
  const guest = await auth.createGuest('Pressé');
  await assert.rejects(france.submitFrance(guest.id, today, 0, 48.85, 2.35, { today }), (err) => err.status === 409);
  await france.getFranceState(guest.id, today);
  await france.submitFrance(guest.id, today, 0, 48.85, 2.35, { today });
  await assert.rejects(france.submitFrance(guest.id, today, 0, 48.85, 2.35, { today }), (err) => err.status === 409);
  await assert.rejects(france.submitFrance(guest.id, '2020-01-01', 1, 48.85, 2.35), (err) => err.status === 409);
});

test('la fusion de deux fiches garde les parties France', async () => {
  const from = await auth.createGuest('Ancienne fiche');
  const into = await auth.createGuest('Nouvelle fiche');
  await play(from.id, 3);
  await auth.mergePlayers(from.id, into.id);
  const moved = await db.prepare('SELECT COUNT(*) AS n FROM france_guesses WHERE user_id = ?').get(into.id);
  assert.equal(moved.n, 3);
});

test('les lieux se rechargent quand le fichier change, pas avant', async () => {
  assert.equal(await france.seedFrance(), 0);
});
