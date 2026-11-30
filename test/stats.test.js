// Statistiques par thème, sur une base temporaire.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-stats-'));
process.env.DATA_DIR = dataDir;

const { db, seedCatalog, THEMES, themeOf } = await import('../src/db.js');
const game = await import('../src/game.js');
const auth = await import('../src/auth.js');
const { MIN_RANKED_PLACES, statsFor } = await import('../src/stats.js');

await seedCatalog();
// Une date à venir : sa partie est tirée avec le dosage par thème.
const day = game.shiftDate(game.todayStr(), 3);
await game.ensureDaily(day);
const pins = await db.prepare(`
  SELECT dp.idx, p.category, p.lat, p.lng FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id
  WHERE dp.date = ? ORDER BY dp.idx`).all(day);

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// Écrit les réponses d'un joueur sans passer par le chrono : pointsOf donne
// le score sur 100 de chaque lieu. Un bonus est enregistré doublé, comme en jeu.
async function answer(userId, date, pointsOf) {
  const rows = await db.prepare('SELECT dp.idx, p.category FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id WHERE dp.date = ? ORDER BY dp.idx').all(date);
  for (const row of rows) {
    const bonus = row.idx >= rows.length - game.BONUS_PINS;
    const base = pointsOf(row);
    await db.prepare(`
      INSERT INTO guesses (user_id, date, idx, lat, lng, dist_km, points, seconds, speed, missed, created_at)
      VALUES (?, ?, ?, 0, 0, 0, ?, 5, 1, ?, ?)`).run(userId, date, row.idx, base * (bonus ? game.BONUS_MULTIPLIER : 1), base === 0 ? 1 : 0, new Date().toISOString());
  }
}

const ace = await auth.createGuest('AsDesVilles');
const rookie = await auth.createGuest('Debutante');
const idle = await auth.createGuest('SansPartie');
// L'as réussit les villes (100) et rate le reste (40). La débutante fait 60 partout.
await answer(ace.id, day, (row) => (themeOf(row.category) === 'villes' ? 100 : 40));
await answer(rookie.id, day, () => 60);

test('stats : la moyenne du joueur compte un bonus comme un lieu simple', async () => {
  const stats = await statsFor(ace.id);
  // 5 villes à 100 et 5 autres lieux à 40, quels que soient les 3 bonus.
  assert.deepEqual(stats.me, { places: 10, average: 70, bullseyes: 5, missed: 0 });
  assert.deepEqual((await statsFor(rookie.id)).me, { places: 10, average: 60, bullseyes: 0, missed: 0 });
  assert.equal(stats.all.places, 20);
  assert.equal(stats.all.average, 65);
});

test('stats : une barre par thème, dans l\'ordre du jeu, avec la moyenne de tous les joueurs', async () => {
  const stats = await statsFor(ace.id);
  assert.deepEqual(stats.themes.map((theme) => theme.key), ['villes', 'pays', 'sites', 'nature']);
  const byKey = Object.fromEntries(stats.themes.map((theme) => [theme.key, theme]));
  assert.deepEqual(byKey.villes.mine, { places: 5, average: 100, bullseyes: 5, missed: 0 });
  assert.equal(byKey.villes.all.average, 80, 'moyenne de 100 et de 60');
  assert.equal(byKey.pays.mine.average, 40);
  assert.equal(byKey.pays.mine.places, 2);
  assert.equal(byKey.nature.all.places, 2, 'un lieu de nature par joueur');
  assert.equal(byKey.villes.label, THEMES.villes.label);
});

test('stats : le détail par type de lieu ne cite que des types joués', async () => {
  const stats = await statsFor(ace.id);
  const played = new Set(pins.map((pin) => pin.category));
  assert.deepEqual(new Set(stats.categories.map((category) => category.key)), played);
  for (const category of stats.categories) {
    assert.equal(category.theme, themeOf(category.key));
    assert.ok(category.mine.places >= 1);
    assert.ok(category.label.length > 0);
  }
});

test('stats : classement par thème à partir de 5 lieux, le meilleur devant', async () => {
  const stats = await statsFor(rookie.id);
  assert.equal(stats.minPlaces, MIN_RANKED_PLACES);
  assert.deepEqual(stats.boards.villes.map((row) => [row.rank, row.pseudo, row.average, row.places, row.me]), [
    [1, 'AsDesVilles', 100, 5, false],
    [2, 'Debutante', 60, 5, true],
  ]);
  // Deux pays joués chacun : pas assez pour un classement.
  assert.deepEqual(stats.boards.pays, []);
  assert.equal('id' in stats.boards.villes[0], false, 'l\'identifiant interne ne sort pas');
});

test('stats : un joueur sans réponse voit les moyennes des autres, pas les siennes', async () => {
  const stats = await statsFor(idle.id);
  assert.equal(stats.me, null);
  assert.equal(stats.themes[0].mine, null);
  assert.equal(stats.themes[0].all.average, 80);
  assert.equal((await statsFor(null)).me, null, 'visiteur sans compte');
});

test('stats : une partie d\'essai et un lieu hors délai', async () => {
  const key = await game.startPractice(idle.id);
  await answer(idle.id, key, () => 100);
  assert.equal((await statsFor(idle.id)).me, null, 'une partie d\'essai ne compte pas');

  const next = game.shiftDate(day, 1);
  await game.ensureDaily(next);
  await answer(idle.id, next, (row) => (row.idx === 0 ? 0 : 50));
  const { me } = await statsFor(idle.id);
  assert.deepEqual(me, { places: 10, average: 45, bullseyes: 0, missed: 1 });
});
