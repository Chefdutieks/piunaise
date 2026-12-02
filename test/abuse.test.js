// Ce qu'un visiteur malveillant ne doit plus pouvoir faire : arrêter le
// serveur avec une adresse mal formée, choisir sa clé de limite de débit,
// répondre à un lieu jamais ouvert, créer des parties d'essai sans passer par
// le serveur, ou faire télécharger des tuiles sans frein.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-abus-'));
process.env.DATA_DIR = dataDir;
// Un faux fournisseur de tuiles qui garde chaque demande sans répondre : le
// test décide quand il raccroche. Lancé avant le jeu, qui lit son adresse au
// chargement.
const held = new Set();
const provider = createServer((req, res) => { held.add(res.socket); });
await new Promise((resolve) => { provider.listen(0, '127.0.0.1', resolve); });
process.env.TILE_JSON_URL = `http://127.0.0.1:${provider.address().port}/planet`;
const hangUp = () => { for (const socket of held) socket.destroy(); held.clear(); };

const { db, seedCatalog } = await import('../src/db.js');
const game = await import('../src/game.js');
const auth = await import('../src/auth.js');
const { clientIp, decoded, pathOf } = await import('../src/request.js');
const { getTile } = await import('../src/tiles.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const server = readFileSync(join(ROOT, 'server.js'), 'utf8');

await seedCatalog();
const today = game.todayStr();
await game.ensureDaily(today);

after(async () => {
  hangUp();
  provider.close();
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// ---- Adresse mal formée ---------------------------------------------------

test('adresse : une adresse que l\'URL refuse donne null au lieu de lever', () => {
  for (const raw of ['//', '///', '//[', '//:80']) assert.equal(pathOf(raw), null, raw);
  assert.equal(pathOf('/api/daily?apercu=1'), '/api/daily');
  assert.equal(pathOf('/'), '/');
});

test('adresse : le serveur la lit avant tout le reste, et répond 400', () => {
  const start = server.indexOf('const server = createServer(');
  const body = server.slice(start, server.indexOf('handle(req, res)', start));
  assert.match(body, /const path = pathOf\(req\.url\);/);
  assert.match(body, /if \(path === null\) \{\s+sendJson\(res, 400/);
  assert.doesNotMatch(body, /new URL\(/, 'new URL lève hors du catch de handle() et arrête le processus');
});

test('adresse : un texte mal encodé donne null, dans un chemin comme dans un cookie', () => {
  assert.equal(decoded('%E0'), null);
  assert.equal(decoded('caf%C3%A9'), 'café');
  assert.deepEqual(auth.parseCookies({ headers: { cookie: 'sid=abc; casse=%E0; autre=ok' } }), { sid: 'abc', autre: 'ok' });
});

// ---- Limites de débit -----------------------------------------------------

const request = (headers, remoteAddress = '10.0.0.9') => ({ headers, socket: { remoteAddress } });

test('limites : derrière Cloudflare, la clé est l\'adresse que Cloudflare écrit', () => {
  const forged = request({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7', 'cf-connecting-ip': '203.0.113.7' });
  assert.equal(clientIp(forged, true), '203.0.113.7');
  // Sans l'en-tête de Cloudflare : la dernière entrée, jamais la première.
  assert.equal(clientIp(request({ 'x-forwarded-for': '1.2.3.4, 198.51.100.2' }), true), '198.51.100.2');
  assert.equal(clientIp(request({}), true), '10.0.0.9');
});

test('limites : sans relais de confiance, les en-têtes ne comptent pas', () => {
  const forged = request({ 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' });
  assert.equal(clientIp(forged, false), '10.0.0.9');
});

// ---- Lieu jamais ouvert ---------------------------------------------------

test('chrono : une réponse à un lieu que le serveur n\'a pas montré est refusée', async () => {
  const player = await auth.createGuest('Pressé');
  await assert.rejects(() => game.submitGuess(player.id, today, 0, 0, 0), { status: 409, message: /pas encore ouvert/ });
  // Une fois le lieu ouvert, la même réponse passe.
  await game.getState(player.id, today);
  assert.equal(await game.submitGuess(player.id, today, 0, 0, 0), false);
  // Le lieu suivant n'est pas ouvert par la réponse au premier.
  await assert.rejects(() => game.submitGuess(player.id, today, 1, 0, 0), { status: 409, message: /pas encore ouvert/ });
});

// ---- Parties d'essai ------------------------------------------------------

const practiceCount = async () => (await db.prepare("SELECT COUNT(*) AS n FROM dailies WHERE date LIKE 'essai-%'").get()).n;

test('essai : seule une clé créée par le serveur ouvre une partie', async () => {
  const player = await auth.createGuest('Bricoleur');
  const forged = `essai-${player.id}-${Date.now() + 5}`;
  const before = await practiceCount();
  assert.equal(await game.practiceOf(forged, player.id), false);
  await assert.rejects(() => game.submitGuess(player.id, forged, 0, 0, 0), { status: 409 });
  assert.equal(await practiceCount(), before, 'aucune partie créée par une clé inventée');

  const real = await game.startPractice(player.id);
  assert.equal(await game.practiceOf(real, player.id), true);
  const other = await auth.createGuest('Voisin');
  assert.equal(await game.practiceOf(real, other.id), false, 'la partie d\'un autre joueur');
});

test('essai : une clé démesurée n\'a pas la forme d\'une partie', () => {
  assert.equal(game.ownsPractice(`essai-7-${'9'.repeat(4000)}`, 7), false);
  assert.equal(game.ownsPractice('essai-7-1', 7), false);
  assert.equal(game.ownsPractice(`essai-7-${Date.now()}`, 7), true);
});

test('essai : la lecture d\'une partie passe par la vérification, et la purge tourne chaque heure', () => {
  assert.match(server, /key && await practiceOf\(key, user\.id\) \? key : todayStr\(\)/);
  const hourly = server.slice(server.indexOf('setInterval(() => {\n  purgeOldPractice()'));
  assert.ok(hourly.startsWith('setInterval'), 'la purge des parties d\'essai n\'est plus dans la tâche horaire');
});

// ---- Tuiles ---------------------------------------------------------------

test('tuiles : la limite est consultée avant tout téléchargement, pas pour une tuile en cache', async () => {
  let asked = 0;
  const refuse = () => { asked += 1; throw Object.assign(new Error('limite'), { status: 429 }); };
  // Absente du cache : la limite est consultée et son refus remonte tel quel.
  await assert.rejects(() => getTile(5, 3, 3, refuse), { status: 429 });
  assert.equal(asked, 1);
  // Coordonnées invalides : refusées avant même la limite.
  await assert.rejects(() => getTile(2, 9, 0, refuse), { status: 400 });
  assert.equal(asked, 1);
});

test('tuiles : la route pose une limite par visiteur sur les téléchargements', () => {
  const start = server.indexOf('/^\\/tiles\\/');
  const route = server.slice(start, start + 700);
  assert.match(route, /getTile\(Number\(z\), Number\(x\), Number\(y\), \(\) => rateLimit\(`tuile:\$\{clientIp\(ctx\.req\)\}`, TILE_FETCHES_PER_MINUTE, 60e3\)\)/);
});

test('tuiles : les téléchargements de front sont bornés, les suivants attendent ou sont refusés', async () => {
  // 90 tuiles demandées d'un coup à un fournisseur qui ne répond pas : 6
  // téléchargements partent, 60 demandes attendent, les 24 autres sont
  // refusées tout de suite.
  const pending = Array.from({ length: 90 }, (_, x) => getTile(9, x, 7).then(() => 200, (err) => err.status));
  const early = [];
  for (const outcome of pending) outcome.then((status) => early.push(status));
  await new Promise((resolve) => { setTimeout(resolve, 250); });
  const refused = [...early];
  assert.equal(refused.length, 24, 'la file n\'a pas refusé le surplus');
  assert.ok(refused.every((status) => status === 503));
  assert.ok(held.size <= 6, `${held.size} téléchargements de front, 6 au plus attendus`);
  // Le fournisseur raccroche : tout ce qui attendait échoue en 502, plus rien ne reste en file.
  const drain = setInterval(hangUp, 20);
  const statuses = await Promise.all(pending);
  clearInterval(drain);
  assert.equal(statuses.filter((status) => status === 502).length, 66);
});
