// Tests de la fusion de deux fiches de joueur par l'admin.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-fusion-'));
process.env.DATA_DIR = dataDir;

const { db, seedCatalog } = await import('../src/db.js');
const game = await import('../src/game.js');
const auth = await import('../src/auth.js');

await seedCatalog();
const today = game.todayStr();
await game.ensureDaily(today);
const pins = await db.prepare('SELECT p.lat, p.lng FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id WHERE dp.date = ? ORDER BY dp.idx').all(today);

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// Joue les `count` premiers lieux de la partie du jour, dans le mille.
async function play(userId, count = pins.length) {
  for (let idx = 0; idx < count; idx++) {
    await game.getState(userId, today);
    await game.submitGuess(userId, today, idx, pins[idx].lat, pins[idx].lng);
  }
}

const count = async (table, userId) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId)).n;
const userRow = async (userId) => {
  const row = await db.prepare('SELECT kind, pseudo, google_sub FROM users WHERE id = ?').get(userId);
  return row ? { ...row } : null;
};
const account = (sub, name, provider = 'google') => auth.loginWithProvider({ provider, sub, email: null, name }, null);

// Ouvre une session et renvoie le cookie que le navigateur garderait.
async function sessionCookie(userId) {
  const headers = {};
  await auth.createSession({ getHeader: (name) => headers[name], setHeader: (name, value) => { headers[name] = value; } }, userId);
  return headers['Set-Cookie'][0].split(';')[0];
}

test('fusion : un compte neuf versé dans l\'invité qui a joué, l\'invité garde tout et devient un compte', async () => {
  const guest = await auth.createGuest('Vétéran');
  await play(guest.id);
  const fresh = await account('fusion-1', 'Prénom');
  await play(fresh, 1);
  const cookie = await sessionCookie(fresh);

  const preview = await auth.mergePreview(fresh, guest.id);
  assert.deepEqual(preview, {
    from: { id: fresh, pseudo: 'Prénom' },
    into: { id: guest.id, pseudo: 'Vétéran' },
    kept: [],
    lost: [today],
    providers: ['google'],
    conflict: null,
  });
  // L'aperçu n'a rien écrit.
  assert.equal(await count('identities', fresh), 1);

  assert.deepEqual(await auth.mergePlayers(fresh, guest.id), preview);
  assert.equal(await userRow(fresh), null);
  assert.deepEqual(await userRow(guest.id), { kind: 'google', pseudo: 'Vétéran', google_sub: 'fusion-1' });
  assert.equal(await count('guesses', guest.id), pins.length);
  assert.equal(await count('results', guest.id), 1);
  assert.equal(await count('identities', guest.id), 1);
  assert.equal(await count('guesses', fresh), 0);
  // Le navigateur connecté sous l'ancienne fiche ouvre maintenant la fiche gardée.
  const user = await auth.currentUser({ headers: { cookie } });
  assert.equal(user.id, guest.id);
  assert.deepEqual(user.providers, ['google']);
  // La connexion Google suivante retrouve la fiche fusionnée.
  assert.equal(await account('fusion-1', 'Prénom'), guest.id);
});

test('fusion : un invité versé dans un compte lui cède la partie d\'un jour libre', async () => {
  const guest = await auth.createGuest('De passage');
  await play(guest.id);
  const owner = await account('fusion-2', 'Titulaire');

  const plan = await auth.mergePlayers(guest.id, owner);
  assert.deepEqual(plan.kept, [today]);
  assert.deepEqual(plan.lost, []);
  assert.deepEqual(plan.providers, []);
  assert.equal(await userRow(guest.id), null);
  assert.equal((await userRow(owner)).pseudo, 'Titulaire');
  assert.equal(await count('guesses', owner), pins.length);
  assert.equal(await count('results', owner), 1);
  assert.equal((await game.getState(owner, today)).finished, true);
});

test('fusion : la partie du jour de la fiche gardée n\'est jamais écrasée', async () => {
  const kept = await auth.createGuest('Gardée');
  await play(kept.id, 3);
  const dropped = await auth.createGuest('Supprimée');
  await play(dropped.id);

  const plan = await auth.mergePlayers(dropped.id, kept.id);
  assert.deepEqual(plan.lost, [today]);
  assert.equal(await count('guesses', kept.id), 3);
  assert.equal(await count('results', kept.id), 0);
  assert.deepEqual(await userRow(kept.id), { kind: 'guest', pseudo: 'Gardée', google_sub: null });
});

test('fusion : deux connexions du même fournisseur bloquent tout, sans rien modifier', async () => {
  const a = await account('fusion-3a', 'Alpha');
  const b = await account('fusion-3b', 'Bravo');
  assert.equal((await auth.mergePreview(a, b)).conflict, 'google');
  await assert.rejects(auth.mergePlayers(a, b), (err) => err instanceof auth.AuthError && err.status === 409);
  assert.equal((await userRow(a)).google_sub, 'fusion-3a');
  assert.equal((await userRow(b)).google_sub, 'fusion-3b');

  // Deux fournisseurs différents se réunissent sur la même fiche.
  const apple = await account('fusion-3c', 'Charlie', 'apple');
  const plan = await auth.mergePlayers(apple, a);
  assert.deepEqual(plan.providers, ['apple']);
  assert.deepEqual((await db.prepare('SELECT provider FROM identities WHERE user_id = ? ORDER BY provider').all(a)).map((row) => row.provider), ['apple', 'google']);
});

test('fusion : une fiche inconnue ou la même fiche deux fois est refusée', async () => {
  const guest = await auth.createGuest('Seule');
  await assert.rejects(auth.mergePlayers(guest.id, guest.id), /différentes/);
  await assert.rejects(auth.mergePlayers(guest.id, 999_999), (err) => err.status === 404);
  await assert.rejects(auth.mergePreview(999_999, guest.id), (err) => err.status === 404);
  assert.equal((await userRow(guest.id)).pseudo, 'Seule');
});

test('fusion : les pins perso et le suivi de la fiche supprimée passent à la fiche gardée', async () => {
  const from = await auth.createGuest('Auteur');
  const into = await auth.createGuest('Héritier');
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO pins (source, title, category, lat, lng, difficulty, tolerance_km, scale_km, created_by, created_at)
    VALUES ('custom', 'Lieu perso', 'perso', 1, 2, 1, 25, 1000, ?, ?)`).run(from.id, now);
  await db.prepare('INSERT INTO events (at, day, type, user_id, pseudo, data) VALUES (?, ?, ?, ?, ?, ?)').run(now, today, 'visite', from.id, 'Auteur', '{}');

  await auth.mergePlayers(from.id, into.id);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pins WHERE created_by = ?').get(into.id)).n, 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM events WHERE user_id = ? AND type = 'visite'").get(into.id)).n, 1);
});

test('joueurs : la liste de l\'admin donne le type, les connexions et les parties de chacun', async () => {
  const guest = await auth.createGuest('Listée');
  await play(guest.id);
  const member = await account('fusion-liste', 'Membre', 'discord');
  const players = await auth.listPlayers();
  const byId = new Map(players.map((p) => [p.id, p]));
  assert.deepEqual(
    { ...byId.get(guest.id), createdAt: null, lastSeenAt: null },
    { id: guest.id, pseudo: 'Listée', kind: 'guest', providers: [], createdAt: null, lastSeenAt: null, finished: 1, best: byId.get(guest.id).best },
  );
  assert.ok(byId.get(guest.id).best > 0);
  assert.deepEqual(byId.get(member).providers, ['discord']);
  assert.equal(byId.get(member).kind, 'member');
  assert.equal(byId.get(member).best, null);
  assert.deepEqual(players.map((p) => p.id), [...players.map((p) => p.id)].sort((x, y) => x - y));
});
