// Tests du journal et du suivi des joueurs, sur une base temporaire.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-suivi-'));
process.env.DATA_DIR = dataDir;

const { db, seedCatalog } = await import('../src/db.js');
const game = await import('../src/game.js');
const auth = await import('../src/auth.js');
const events = await import('../src/events.js');

await seedCatalog();
const today = game.todayStr();

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// Capture ce que le journal écrit pendant fn.
async function captured(fn) {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

test('journal : une ligne datée au format clé=valeur, les vides sont omis', async () => {
  const [line] = await captured(() => events.logLine('reponse', { joueur: 12, pseudo: 'Jean Luc', km: 41.256, manque: false, lat: undefined, titre: null }));
  assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z reponse /);
  assert.ok(line.endsWith('reponse joueur=12 pseudo="Jean Luc" km=41.26 manque=non'), line);
});

test('visiteur : même empreinte dans la journée, autre empreinte le lendemain ou pour un autre appareil', () => {
  const a = events.visitorOf('203.0.113.7', 'Navigateur A', '2026-11-27');
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.equal(events.visitorOf('203.0.113.7', 'Navigateur A', '2026-11-27'), a);
  assert.notEqual(events.visitorOf('203.0.113.7', 'Navigateur A', '2026-11-28'), a);
  assert.notEqual(events.visitorOf('203.0.113.7', 'Navigateur B', '2026-11-27'), a);
  assert.notEqual(events.visitorOf('203.0.113.8', 'Navigateur A', '2026-11-27'), a);
  // L'adresse ne peut pas se retrouver dans l'empreinte : le premier contrôle
  // n'y admet que 12 chiffres hexadécimaux, et une adresse porte des points.
  // Chercher le morceau "203" échouait une fois sur 400 environ, quand le
  // hachage le produisait par hasard.
});

test('appareil : téléphone, tablette ou ordinateur, avec système et navigateur', () => {
  assert.deepEqual(events.deviceOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'), { device: 'téléphone', os: 'iOS', browser: 'Safari' });
  assert.deepEqual(events.deviceOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'), { device: 'ordinateur', os: 'macOS', browser: 'Chrome' });
  assert.deepEqual(events.deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), { device: 'ordinateur', os: 'Windows', browser: 'Edge' });
  assert.deepEqual(events.deviceOf('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36'), { device: 'téléphone', os: 'Android', browser: 'Chrome' });
  assert.deepEqual(events.deviceOf(undefined), { device: 'ordinateur', os: 'autre', browser: 'autre' });
});

test('suivi : un événement s\'écrit au journal et en base, puis se relit avec ses filtres', async () => {
  const guest = await auth.createGuest('Traceuse');
  const lines = await captured(async () => {
    await events.track('visite', { visitor: 'abcdef012345' }, { appareil: 'téléphone' });
    await events.track('inscription', { user: guest, visitor: 'abcdef012345' }, { type: 'invité' });
    await events.track('reponse', { user: guest }, { lieu: 3, points: 61, manque: false });
  });
  assert.equal(lines.length, 3);
  assert.ok(lines[2].includes(`reponse joueur=${guest.id} pseudo=Traceuse lieu=3 points=61 manque=non`), lines[2]);

  const all = await events.recentEvents();
  assert.deepEqual(all.slice(0, 3).map((e) => e.type), ['reponse', 'inscription', 'visite']);
  assert.deepEqual(all[0].data, { lieu: 3, points: 61, manque: false });
  assert.equal(all[0].day, today);
  assert.equal(all[2].user_id, null);
  assert.equal(all[2].visitor, 'abcdef012345');

  assert.deepEqual((await events.recentEvents({ type: 'visite' })).map((e) => e.type), ['visite']);
  assert.equal((await events.recentEvents({ search: 'TRACE' })).length, 2);
  assert.equal((await events.recentEvents({ search: 'personne' })).length, 0);
  assert.deepEqual((await events.recentEvents({ before: all[0].id, limit: 1 })).map((e) => e.type), ['inscription']);
});

test('suivi : un échec d\'écriture ne casse pas l\'action du joueur', async () => {
  const errors = [];
  const original = console.error;
  console.error = (line) => errors.push(String(line));
  try {
    // Un objet qui se contient lui-même ne peut pas s'écrire en JSON.
    const loop = {};
    loop.self = loop;
    await captured(() => events.track('reponse', {}, { data: loop }));
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /non enregistré/);
});

test('tableau de bord : visites, nouveaux joueurs, parties et lieux du jour', async () => {
  // Le serveur tire la partie du jour à son démarrage.
  await game.ensureDaily(today);
  const before = await events.overview();
  const player = await auth.createGuest('Assidue');
  const pins = await db.prepare('SELECT p.lat, p.lng FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id WHERE dp.date = ? ORDER BY dp.idx').all(today);
  for (const [idx, pin] of pins.entries()) {
    await game.getState(player.id, today);
    // Le dernier lieu reste sans punaise : il compte comme manqué.
    if (idx === pins.length - 1) await game.submitGuess(player.id, today, idx, null, null);
    else await game.submitGuess(player.id, today, idx, pin.lat, pin.lng);
  }
  const starter = await auth.createGuest('Pressée');
  await game.getState(starter.id, today);
  await game.submitGuess(starter.id, today, 0, pins[0].lat, pins[0].lng);
  await captured(async () => {
    await events.track('visite', { visitor: 'aaaaaaaaaaaa' });
    await events.track('visite', { visitor: 'aaaaaaaaaaaa' });
    await events.track('visite', { visitor: 'bbbbbbbbbbbb' });
  });

  const view = await events.overview();
  assert.equal(view.today, today);
  assert.equal(view.days.length, 14);
  assert.equal(view.days[0].date, today);
  assert.equal(view.days[1].date, game.shiftDate(today, -1));
  const [day] = view.days;
  const [dayBefore] = before.days;
  assert.equal(day.visits - dayBefore.visits, 3);
  assert.equal(day.visitors - dayBefore.visitors, 2);
  assert.equal(day.newPlayers - dayBefore.newPlayers, 2);
  assert.equal(day.started - dayBefore.started, 2);
  assert.equal(day.finished - dayBefore.finished, 1);
  assert.ok(day.avgScore > 0 && day.avgSeconds >= 0);
  // Un jour sans partie finie n'a ni score ni temps moyen.
  assert.equal(view.days[5].avgScore, null);

  assert.equal(view.places.length, pins.length);
  assert.equal(view.places[0].answers - before.places[0].answers, 2);
  assert.equal(view.places[0].distKm, 0);
  const last = view.places.at(-1);
  assert.equal(last.missed - before.places.at(-1).missed, 1);
  assert.ok(view.types.some((t) => t.type === 'visite' && t.count >= 3));
});

test('suivi : les événements trop anciens sont purgés', async () => {
  const old = new Date(Date.now() - 200 * 86400e3).toISOString();
  await db.prepare('INSERT INTO events (at, day, type, data) VALUES (?, ?, ?, ?)').run(old, old.slice(0, 10), 'visite', '{}');
  const count = async () => (await db.prepare('SELECT COUNT(*) AS n FROM events WHERE at = ?').get(old)).n;
  assert.equal(await count(), 1);
  await events.purgeOldEvents();
  assert.equal(await count(), 0);
});
