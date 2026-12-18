// Tests du mode Live, le salon entre amis :  node --test test/

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-live-'));
process.env.DATA_DIR = dataDir;

const { db, now, seedCatalog, themeOf } = await import('../src/db.js');
const game = await import('../src/game.js');
const live = await import('../src/live.js');
const { statsFor } = await import('../src/stats.js');

await seedCatalog();
const france = await import('../src/france.js');
await france.seedFrance();
// Compte à rebours raccourci : un test attend l'ouverture du premier lieu.
live.LIVE.countdownMs = 300;

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

let nextUser = 0;
async function newPlayer() {
  nextUser += 1;
  const { id } = await db.prepare(`
    INSERT INTO users (kind, pseudo, pseudo_key, created_at, last_seen_at) VALUES ('guest', ?, ?, ?, ?) RETURNING id`)
    .get(`live${nextUser}`, `live${nextUser}`, now(), now());
  return Number(id);
}

const targetOf = async (key, idx) => db.prepare(`
  SELECT p.lat, p.lng FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id WHERE dp.date = ? AND dp.idx = ?`).get(key, idx);

// Ouvre un salon à deux joueurs et le lance. Rend l'instant où le premier lieu s'ouvre.
async function startedRoom(settings = null) {
  const host = await newPlayer();
  const guest = await newPlayer();
  const code = await live.createRoom(host);
  await live.joinRoom(guest, code);
  if (settings) await live.setSettings(host, code, settings);
  const at = Date.now();
  await live.startRoom(host, code, at);
  return { host, guest, code, opensAt: at + live.LIVE.countdownMs };
}

test('salon : un code de quatre lettres, l\'hôte y est déjà', async () => {
  const host = await newPlayer();
  const code = await live.createRoom(host);
  assert.match(code, /^[A-HJ-NP-Z]{4}$/);
  const state = await live.roomState(host, code);
  assert.equal(state.phase, 'lobby');
  assert.equal(state.host, true);
  assert.deepEqual(state.players.map((p) => p.me), [true]);
  assert.equal(state.game, null, 'aucun tirage avant le départ');
});

test('salon : un code tapé en minuscules mène au même salon', async () => {
  const host = await newPlayer();
  const code = await live.createRoom(host);
  const guest = await newPlayer();
  await live.joinRoom(guest, live.cleanCode(` ${code.toLowerCase()} `));
  assert.equal((await live.roomState(guest, code)).players.length, 2);
});

test('salon : seul l\'hôte lance, et personne n\'entre après le départ', async () => {
  const host = await newPlayer();
  const guest = await newPlayer();
  const code = await live.createRoom(host);
  await live.joinRoom(guest, code);
  await assert.rejects(live.startRoom(guest, code), { status: 403 });
  await live.startRoom(host, code);
  await assert.rejects(live.joinRoom(await newPlayer(), code), { status: 409 });
  // Un joueur déjà inscrit revient sans erreur.
  await live.joinRoom(guest, code);
  await assert.rejects(live.roomState(await newPlayer(), code), { status: 403 });
});

test('salon : code inconnu', async () => {
  await assert.rejects(live.joinRoom(await newPlayer(), 'ZZZZ'), { status: 404 });
  await assert.rejects(live.joinRoom(await newPlayer(), '12'), { status: 404 });
});

test('salon : l\'hôte qui part avant le départ passe la main, le dernier ferme le salon', async () => {
  const host = await newPlayer();
  const guest = await newPlayer();
  const code = await live.createRoom(host);
  await live.joinRoom(guest, code);
  await live.leaveRoom(host, code);
  const state = await live.roomState(guest, code);
  assert.equal(state.host, true);
  await live.leaveRoom(guest, code);
  await assert.rejects(live.joinRoom(await newPlayer(), code), { status: 404 });
});

test('salon : plein à 12 joueurs', async () => {
  const host = await newPlayer();
  const code = await live.createRoom(host);
  for (let i = 1; i < live.LIVE.maxPlayers; i++) await live.joinRoom(await newPlayer(), code);
  await assert.rejects(live.joinRoom(await newPlayer(), code), { status: 409 });
});

test('live : compte à rebours, puis le même lieu pour tout le salon', async () => {
  const { host, guest, code, opensAt } = await startedRoom();
  const waiting = await live.roomState(host, code, opensAt - 1000);
  assert.equal(waiting.phase, 'countdown');
  assert.equal(waiting.game.current, null, 'le lieu reste caché pendant le compte à rebours');
  assert.ok(Math.abs(waiting.opensIn - 1) < 1e-9);

  const a = await live.roomState(host, code, opensAt + 500);
  const b = await live.roomState(guest, code, opensAt + 500);
  assert.equal(a.phase, 'play');
  assert.equal(a.game.current.title, b.game.current.title);
  assert.equal(a.game.current.idx, 0);
  assert.equal(a.game.current.lat, undefined, 'aucune coordonnée avant la réponse');
  assert.ok(Math.abs(a.game.current.elapsedSeconds - 0.5) < 1e-9);
});

test('live : pas de réponse avant l\'ouverture du lieu', async () => {
  const { host, code, opensAt } = await startedRoom();
  await assert.rejects(live.submitLiveGuess(host, code, 0, 0, 0, opensAt - 100), { status: 409 });
});

test('live : le lieu se ferme quand tout le salon a répondu, puis la pause montre les points', async () => {
  const { host, guest, code, opensAt } = await startedRoom();
  // Les réponses sont chronométrées sur l'horloge réelle : on attend l'ouverture.
  await new Promise((resolve) => { setTimeout(resolve, Math.max(0, opensAt - Date.now()) + 20); });
  const state = await live.roomState(host, code);
  const target = await targetOf(state.game.date, 0);

  await live.submitLiveGuess(host, code, 0, target.lat, target.lng);
  const half = await live.roomState(host, code);
  assert.equal(half.phase, 'play', 'le lieu attend le second joueur');
  assert.equal(half.game.current, null, 'l\'hôte a répondu : plus de lieu à lui montrer');
  assert.equal(half.game.done.length, 1);
  assert.deepEqual(half.players.map((p) => p.answered).sort(), [false, true]);

  await live.submitLiveGuess(guest, code, 0, -target.lat, ((target.lng + 90 + 540) % 360) - 180);
  const pause = await live.roomState(guest, code);
  assert.equal(pause.phase, 'pause');
  assert.equal(pause.round, 1);
  assert.ok(pause.opensIn > 7 && pause.opensIn <= live.LIVE.pauseMs / 1000);
  assert.equal(pause.players[0].pseudo, half.players.find((p) => p.me).pseudo, 'le plus près passe en tête');
  assert.ok(pause.players[0].last.points > pause.players[1].last.points);
  // La pause montre la punaise de chacun, et le lieu fermé.
  assert.equal(pause.closed, 0);
  assert.ok(pause.players.every((p) => Number.isFinite(p.last.lat) && Number.isFinite(p.last.lng)));
  assert.ok(pause.players.every((p) => p.pins === undefined), 'les punaises de toute la partie attendent la fin');
  // Une réponse en retard au lieu fermé est refusée.
  await assert.rejects(live.submitLiveGuess(guest, code, 0, 0, 0), { status: 409 });
});

test('live : à la fin du temps, les absents prennent zéro et la partie continue', async () => {
  const { host, guest, code, opensAt } = await startedRoom();
  const late = opensAt + (game.SPEED.limitSeconds + 3) * 1000;
  const state = await live.roomState(host, code, late);
  assert.equal(state.phase, 'pause');
  assert.equal(state.round, 1);
  assert.deepEqual(state.players.map((p) => p.last), [{ points: 0, missed: true }, { points: 0, missed: true }]);
  // Un salon que personne ne regarde avance quand même, lieu après lieu.
  const end = await live.roomState(guest, code, opensAt + 3600e3);
  assert.equal(end.phase, 'end');
  assert.equal(end.game.done.length, end.game.total);
  assert.equal(end.game.finished, true);
  // L'écran de fin reçoit la punaise de chacun sur chaque lieu.
  assert.ok(end.players.every((p) => p.pins.length === end.game.total));
  assert.ok(end.players.every((p) => p.pins.every((pin) => pin.missed && pin.lat === undefined)));
});

test('live : une partie de salon ne compte ni au classement ni dans les stats', async () => {
  const { host, code, opensAt } = await startedRoom();
  const end = await live.roomState(host, code, opensAt + 3600e3);
  assert.equal(end.phase, 'end');
  assert.ok(game.isLive(end.game.date));
  const results = await db.prepare('SELECT COUNT(*) AS n FROM results WHERE date = ?').get(end.game.date);
  assert.equal(Number(results.n), 0);
  const pseudo = end.players.find((p) => p.me).pseudo;
  assert.ok(!JSON.stringify(await statsFor(null)).includes(`"${pseudo}"`), 'absent des classements par thème');
  // Une partie de salon ne se joue pas par la route de la partie du jour.
  await assert.rejects(game.submitGuess(host, end.game.date, 0, 0, 0), { status: 409 });
});

test('live : le tirage d\'un salon ne consomme aucun lieu de la partie du jour', async () => {
  const { host, code, opensAt } = await startedRoom();
  const { game: state } = await live.roomState(host, code, opensAt);
  const used = await db.prepare(`
    SELECT COUNT(*) AS n FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id
    WHERE dp.date = ? AND p.last_used_on = ?`).get(state.date, state.date);
  assert.equal(Number(used.n), 0);
  assert.ok(state.number < 0, 'numéro négatif, hors de la suite des dailies');
});

test('réglages : la partie du jour par défaut, changés par l\'hôte seul et avant le départ', async () => {
  const host = await newPlayer();
  const guest = await newPlayer();
  const code = await live.createRoom(host);
  await live.joinRoom(guest, code);
  assert.deepEqual((await live.roomState(guest, code)).settings, { map: 'monde', count: 10, seconds: 30, level: 'mix', theme: 'tous' });
  await assert.rejects(live.setSettings(guest, code, { count: 5 }), { status: 403 });
  await assert.rejects(live.setSettings(host, code, { count: 7 }), { status: 400 });
  await assert.rejects(live.setSettings(host, code, { theme: 'plages' }), { status: 400 });
  await live.setSettings(host, code, { count: '15' });
  await live.setSettings(host, code, { seconds: 60 });
  assert.deepEqual((await live.roomState(guest, code)).settings, { map: 'monde', count: 15, seconds: 60, level: 'mix', theme: 'tous' });
  await live.startRoom(host, code);
  await assert.rejects(live.setSettings(host, code, { count: 5 }), { status: 409 });
});

test('réglages : 5 lieux dont un seul bonus, 15 lieux dont 3', async () => {
  for (const [count, bonus] of [[5, 1], [15, 3]]) {
    const { host, code, opensAt } = await startedRoom({ count });
    const { game: state } = await live.roomState(host, code, opensAt);
    assert.equal(state.total, count);
    assert.equal(state.total - state.mainCount, bonus);
    assert.equal(state.maxScore, (count - bonus) * 100 + bonus * 200);
  }
});

test('réglages : un thème et une difficulté s\'appliquent à tout le tirage', async () => {
  const { host, code, opensAt } = await startedRoom({ count: 15, level: 'connus', theme: 'pays' });
  const { game: state } = await live.roomState(host, code, opensAt);
  const pins = await db.prepare(`
    SELECT p.category, p.difficulty FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id WHERE dp.date = ?`).all(state.date);
  assert.equal(pins.length, 15);
  assert.ok(pins.every((p) => themeOf(p.category) === 'pays'), 'que des pays');
  assert.ok(pins.every((p) => Number(p.difficulty) === 1), 'que des pays connus');
});

test('réglages : 15 secondes par lieu, la jauge et la fermeture suivent', async () => {
  const { host, code, opensAt } = await startedRoom({ seconds: 15 });
  const open = await live.roomState(host, code, opensAt + 14000);
  assert.equal(open.phase, 'play');
  assert.equal(open.game.speed.limitSeconds, 15);
  assert.equal(open.game.speed.floorSeconds, 15);
  const closed = await live.roomState(host, code, opensAt + 17500);
  assert.equal(closed.phase, 'pause');
});

test('carte France : le salon joue les lieux du mode France, sans toucher à la partie France du jour', async () => {
  const { host, guest, code, opensAt } = await startedRoom({ map: 'france', count: 5, theme: 'pays' });
  const open = await live.roomState(host, code, opensAt + 500);
  assert.equal(open.game.mode, 'france');
  assert.ok(open.game.frame, 'la carte se cadre sur la France');
  assert.equal(open.game.total, 5);
  assert.ok(['Région', 'Département'].includes(open.game.current.categoryLabel), 'le thème pays devient régions et départements');
  assert.equal((await live.roomState(guest, code, opensAt + 500)).game.current.title, open.game.current.title);
  const end = await live.roomState(host, code, opensAt + 3600e3);
  assert.equal(end.phase, 'end');
  assert.equal(end.game.done.length, 5);
  const results = await db.prepare('SELECT COUNT(*) AS n FROM france_results WHERE date = ?').get(end.game.date);
  assert.equal(Number(results.n), 0, 'aucun résultat au classement France');
  const day = await db.prepare('SELECT number FROM france_days WHERE date = ?').get(end.game.date);
  assert.ok(Number(day.number) < 0, 'hors de la suite des parties France du jour');
  // La purge des vieux salons emporte aussi la partie France.
  await live.purgeOldRooms(Date.now() + 3 * 86400e3);
  const left = await db.prepare('SELECT COUNT(*) AS n FROM france_guesses WHERE date = ?').get(end.game.date);
  assert.equal(Number(left.n), 0);
});
