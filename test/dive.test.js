// Tests du mode Plongée sur une base temporaire.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-plongee-'));
process.env.DATA_DIR = dataDir;

const { db, seedCatalog } = await import('../src/db.js');
const game = await import('../src/game.js');
const dive = await import('../src/dive.js');
const auth = await import('../src/auth.js');

await seedCatalog();
const today = game.todayStr();

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const stepsOf = (date) => db.prepare(`
  SELECT p.id, p.title, p.subtitle, p.category, p.lat, p.lng FROM dive_steps ds JOIN pins p ON p.id = ds.pin_id
  WHERE ds.date = ? ORDER BY ds.idx`).all(date);

test('tirage : cinq étages, un pays puis des lieux de ce pays de plus en plus proches', async () => {
  await dive.ensureDive(today);
  const steps = await stepsOf(today);
  assert.equal(steps.length, 5);
  assert.equal(steps[0].category, 'etat');
  assert.ok(['capitale', 'ville'].includes(steps[1].category));
  for (const step of steps.slice(1)) assert.ok(step.subtitle.endsWith(steps[0].title), `${step.title} hors de ${steps[0].title}`);
  for (let idx = 2; idx < 5; idx++) {
    const km = game.haversineKm(steps[idx - 1].lat, steps[idx - 1].lng, steps[idx].lat, steps[idx].lng);
    assert.ok(km <= dive.STAGES[idx].reachKm, `étage ${idx + 1} à ${Math.round(km)} km`);
  }
});

test('tirage : même date, même plongée, et la partie Classique ne bouge pas', async () => {
  const classic = await db.prepare('SELECT pin_id FROM daily_pins WHERE date = ? ORDER BY idx').all(today);
  const first = (await stepsOf(today)).map((s) => s.id);
  await dive.ensureDive(today);
  assert.deepEqual((await stepsOf(today)).map((s) => s.id), first);
  assert.deepEqual(await db.prepare('SELECT pin_id FROM daily_pins WHERE date = ? ORDER BY idx').all(today), classic);
});

test('tirage : un pays ne revient qu\'une fois tous les autres plongés', async () => {
  const rows = await dive.diveCandidates();
  const played = [];
  for (let day = 0; day < 40; day++) {
    const [country] = dive.drawDive(rows, game.rngFor(`essai-tirage-${day}`), played);
    assert.ok(!played.includes(country), `pays répété au jour ${day + 1}`);
    played.push(country);
  }
  // Tout plongé : le pays qui revient est parmi les plus anciens. Le premier
  // peut sauter si le hasard de ce tirage ne lui trouve pas cinq étages.
  const all = rows.filter((r) => r.category === 'etat').map((r) => r.id);
  const [again] = dive.drawDive(rows, game.rngFor('essai-tirage-fin'), [...played, ...all.filter((id) => !played.includes(id))]);
  assert.ok(played.indexOf(again) >= 0 && played.indexOf(again) < 3, `pays revenu au rang ${played.indexOf(again)}`);
});

test('partie : cinq réponses justes descendent au fond, 1 500 points', async () => {
  const guest = await auth.createGuest('Plongeuse');
  const steps = await stepsOf(today);
  const state = await dive.getDiveState(guest.id, today);
  assert.equal(state.current.idx, 0);
  assert.equal(state.current.frame, null);
  assert.equal(state.current.subtitle, null);
  for (const [idx, step] of steps.entries()) {
    const now = await dive.getDiveState(guest.id, today);
    assert.equal(now.current.idx, idx);
    if (idx > 0) {
      const [[w, s], [e, n]] = now.current.frame;
      assert.ok(step.lat > s && step.lat < n, `étage ${idx + 1} hors du cadre`);
      const lng = step.lng < w ? step.lng + 360 : step.lng;
      assert.ok(lng > w && lng < e, `étage ${idx + 1} hors du cadre`);
    }
    await dive.submitDive(guest.id, today, idx, step.lat, step.lng);
  }
  const end = await dive.getDiveState(guest.id, today, { open: false });
  assert.equal(end.finished, true);
  assert.equal(end.score, dive.DIVE_MAX);
  assert.equal(end.depth, 5);
  assert.equal(end.end, 'fond');
  const board = await dive.diveBoard(today, guest.id);
  assert.equal(board.rows.find((r) => r.me).score, 1500);
});

test('partie : une réponse ratée arrête la plongée, ses points comptent', async () => {
  const guest = await auth.createGuest('Bulle');
  const steps = await stepsOf(today);
  await dive.getDiveState(guest.id, today);
  await dive.submitDive(guest.id, today, 0, steps[0].lat, steps[0].lng);
  await dive.getDiveState(guest.id, today);
  // Étage 2 visé à environ 150 km du bord de la zone : environ 22 points sur 100.
  const over = await dive.submitDive(guest.id, today, 1, Math.min(89, steps[1].lat + 1.5), steps[1].lng);
  assert.equal(over, true);
  const end = await dive.getDiveState(guest.id, today, { open: false });
  assert.equal(end.depth, 1);
  assert.equal(end.end, 'rate');
  assert.equal(end.done[1].passed, false);
  assert.ok(end.done[1].points > 0 && end.done[1].points < 2 * dive.PASS_POINTS);
  assert.equal(end.score, 100 + end.done[1].points);
  await assert.rejects(dive.submitDive(guest.id, today, 2, steps[2].lat, steps[2].lng), /déjà finie/);
});

test('partie : le chrono est commun aux cinq étages, un retard compte zéro', async () => {
  const guest = await auth.createGuest('Apnée');
  const steps = await stepsOf(today);
  await dive.getDiveState(guest.id, today);
  await dive.submitDive(guest.id, today, 0, steps[0].lat, steps[0].lng);
  await dive.getDiveState(guest.id, today);
  await db.prepare('UPDATE dive_runs SET shown_at = ? WHERE user_id = ? AND date = ?').run(Date.now() - 100_000, guest.id, today);
  await dive.submitDive(guest.id, today, 1, steps[1].lat, steps[1].lng);
  const end = await dive.getDiveState(guest.id, today, { open: false });
  assert.equal(end.finished, true);
  assert.equal(end.end, 'temps');
  assert.equal(end.score, 100);
  assert.equal(end.elapsedSeconds, dive.DIVE_SECONDS);
});

test('partie : un onglet fermé pendant la plongée la ferme à la relecture', async () => {
  const guest = await auth.createGuest('Scaphandre');
  await dive.getDiveState(guest.id, today);
  await db.prepare('UPDATE dive_runs SET shown_at = ? WHERE user_id = ? AND date = ?').run(Date.now() - 200_000, guest.id, today);
  const state = await dive.getDiveState(guest.id, today);
  assert.equal(state.finished, true);
  assert.equal(state.current, null);
  assert.equal(state.score, 0);
  assert.ok((await dive.diveBoard(today, guest.id)).rows.some((r) => r.me));
});

test('partie : rien ne se joue avant l\'ouverture, ni dans le désordre', async () => {
  const guest = await auth.createGuest('Tuba');
  const steps = await stepsOf(today);
  await assert.rejects(dive.submitDive(guest.id, today, 0, steps[0].lat, steps[0].lng), /pas encore ouverte/);
  await dive.getDiveState(guest.id, today);
  await assert.rejects(dive.submitDive(guest.id, today, 2, steps[2].lat, steps[2].lng), /déjà joué ou pas encore ouvert/);
});

test('chrono : le temps passé à regarder une réponse ne compte pas', async () => {
  const guest = await auth.createGuest('Palme');
  const steps = await stepsOf(today);
  await dive.getDiveState(guest.id, today);
  await db.prepare('UPDATE dive_runs SET shown_at = ? WHERE user_id = ? AND date = ?').run(Date.now() - 20_000, guest.id, today);
  await dive.submitDive(guest.id, today, 0, steps[0].lat, steps[0].lng);
  // Une minute passe sur la réponse, étage suivant fermé : le chrono est arrêté.
  const paused = await dive.getDiveState(guest.id, today, { open: false });
  assert.ok(Math.abs(paused.elapsedSeconds - 20) < 1);
  const next = await dive.getDiveState(guest.id, today);
  assert.equal(next.current.idx, 1);
  assert.ok(next.elapsedSeconds >= 20 && next.elapsedSeconds < 21);
  await assert.rejects(dive.submitDive(guest.id, today, 0, steps[0].lat, steps[0].lng), /déjà joué/);
});

test('aperçu : lire sans ouvrir ne démarre pas le chrono', async () => {
  const guest = await auth.createGuest('Masque');
  const state = await dive.getDiveState(guest.id, today, { open: false });
  assert.equal(state.started, false);
  assert.equal(state.current, null);
  assert.equal(await db.prepare('SELECT 1 AS ok FROM dive_runs WHERE user_id = ?').get(guest.id), undefined);
});

test('comptes : un invité qui se connecte garde sa plongée du jour', async () => {
  const guest = await auth.createGuest('Nageuse');
  const steps = await stepsOf(today);
  await dive.getDiveState(guest.id, today);
  await dive.submitDive(guest.id, today, 0, steps[0].lat + 20, steps[0].lng);
  const ownerId = await auth.loginWithProvider({ provider: 'google', sub: 'plongee-1', email: 'nageuse@exemple.test', name: 'Nageuse' }, { ...guest, kind: 'guest' });
  const kept = await dive.getDiveState(ownerId, today, { open: false });
  assert.equal(kept.finished, true);
  assert.equal(kept.done.length, 1);
});

test('comptes : la plongée d\'un invité rejoint le compte où il se reconnecte', async () => {
  const profile = { provider: 'google', sub: 'plongee-2', email: 'apnee@exemple.test', name: 'Apnéiste' };
  const ownerId = await auth.loginWithProvider(profile, null);
  const guest = await auth.createGuest('Invité plongeur');
  const steps = await stepsOf(today);
  await dive.getDiveState(guest.id, today);
  await dive.submitDive(guest.id, today, 0, steps[0].lat, steps[0].lng);
  assert.equal(await auth.loginWithProvider(profile, { ...guest, kind: 'guest' }), ownerId);
  const kept = await dive.getDiveState(ownerId, today, { open: false });
  assert.equal(kept.done.length, 1);
  assert.equal(kept.score, 100);
});
