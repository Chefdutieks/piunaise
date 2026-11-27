// Tests de la connexion Google avec un faux Google, et du numéro de version.
// Le serveur est réglé comme en ligne : adresse https, identifiants présents.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';

const CLIENT_ID = 'client-de-test.apps.googleusercontent.com';
const CLIENT_SECRET = 'secret-de-test';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-google-'));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  PUBLIC_URL: 'https://piunaise.app',
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
  // Le .env local active la connexion simulée, interdite sur une adresse publique.
  DEV_LOGIN: '0',
});

const { config, googleEnabled, ROOT } = await import('../src/config.js');
const { db } = await import('../src/db.js');
const auth = await import('../src/auth.js');

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// Réponse du serveur, réduite à ce que le code d'authentification utilise.
function fakeRes() {
  const headers = {};
  return {
    getHeader: (name) => headers[name],
    setHeader: (name, value) => { headers[name] = value; },
    cookies: () => [].concat(headers['Set-Cookie'] ?? []),
  };
}

const cookieValue = (line) => decodeURIComponent(line.split(';')[0].split('=').slice(1).join('='));
const reqWith = (cookie) => ({ headers: cookie ? { cookie } : {} });

// Jeton d'identité au format de Google : trois parties, la deuxième porte les champs.
const idToken = (claims) => `entete.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

const goodClaims = (extra = {}) => ({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  exp: Math.floor(Date.now() / 1000) + 3600,
  sub: '1234567890',
  email: 'joueuse@exemple.test',
  email_verified: true,
  given_name: 'Camille',
  ...extra,
});

// Remplace Google : note l'appel reçu et répond avec le jeton voulu.
function fakeGoogle(claims, status = 200) {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: new URLSearchParams(options.body) });
    return new Response(JSON.stringify(status === 200 ? { id_token: idToken(claims) } : { error: 'invalid_grant' }), { status });
  };
  return calls;
}

// Parcourt l'étape 1 et renvoie de quoi rejouer l'étape 2 comme le ferait un navigateur.
function startLogin() {
  const res = fakeRes();
  const url = new URL(auth.googleAuthUrl(res));
  const state = url.searchParams.get('state');
  return { url, state, stateCookie: res.cookies()[0], req: reqWith(`oauth_state=${encodeURIComponent(state)}`) };
}

const callback = (req, params) => auth.googleProfileFromCallback(req, fakeRes(), new URLSearchParams(params));

test('version : package.json suit la convention majeure.mineure.correctif', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(config.version, pkg.version);
});

test('version : le journal des versions décrit la version courante', () => {
  const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes(`## [${config.version}] - `), `aucune section "## [${config.version}]" dans CHANGELOG.md`);
});

test('google : l\'étape 1 envoie chez Google avec l\'adresse de retour publique', () => {
  assert.equal(googleEnabled, true);
  const { url, state, stateCookie } = startLogin();
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('redirect_uri'), 'https://piunaise.app/auth/google/callback');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'openid email profile');
  assert.ok(state.length >= 32, 'jeton anti-CSRF trop court');
  assert.equal(cookieValue(stateCookie), state);
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(stateCookie.includes(attribute), `cookie sans ${attribute}`);
  assert.ok(!url.href.includes(CLIENT_SECRET), 'le secret ne doit jamais partir dans une adresse');
});

test('google : l\'étape 2 échange le code et renvoie l\'identité', async () => {
  const { state, req } = startLogin();
  const calls = fakeGoogle(goodClaims());
  const profile = await callback(req, { state, code: 'code-recu' });
  assert.deepEqual(profile, { sub: '1234567890', email: 'joueuse@exemple.test', name: 'Camille' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].body.get('code'), 'code-recu');
  assert.equal(calls[0].body.get('client_secret'), CLIENT_SECRET);
  assert.equal(calls[0].body.get('redirect_uri'), 'https://piunaise.app/auth/google/callback');
  assert.equal(calls[0].body.get('grant_type'), 'authorization_code');
});

test('google : le cookie d\'état est effacé après le retour', async () => {
  const { state, req } = startLogin();
  fakeGoogle(goodClaims());
  const res = fakeRes();
  await auth.googleProfileFromCallback(req, res, new URLSearchParams({ state, code: 'c' }));
  const cleared = res.cookies().find((line) => line.startsWith('oauth_state='));
  assert.ok(cleared.includes('Max-Age=0'));
});

test('google : un état absent ou différent est refusé avant tout appel à Google', async () => {
  const { state, req } = startLogin();
  const calls = fakeGoogle(goodClaims());
  await assert.rejects(callback(req, { state: `${state.slice(0, -1)}x`, code: 'c' }), /expirée/);
  await assert.rejects(callback(reqWith(''), { state, code: 'c' }), /expirée/);
  await assert.rejects(callback(req, { code: 'c' }), /expirée/);
  assert.equal(calls.length, 0);
});

test('google : un retour sans code compte comme une annulation', async () => {
  const { state, req } = startLogin();
  const calls = fakeGoogle(goodClaims());
  await assert.rejects(callback(req, { state, error: 'access_denied' }), /annulée/);
  assert.equal(calls.length, 0);
});

test('google : un refus de Google donne une erreur claire', async () => {
  const { state, req } = startLogin();
  fakeGoogle(goodClaims(), 400);
  await assert.rejects(callback(req, { state, code: 'c' }), (err) => err instanceof auth.AuthError && err.status === 502);
});

test('google : un jeton émis pour une autre application, périmé ou d\'un autre émetteur est refusé', async () => {
  const cases = [
    { aud: 'autre-application.apps.googleusercontent.com' },
    { exp: Math.floor(Date.now() / 1000) - 10 },
    { iss: 'https://accounts.exemple.test' },
  ];
  for (const extra of cases) {
    const { state, req } = startLogin();
    fakeGoogle(goodClaims(extra));
    await assert.rejects(callback(req, { state, code: 'c' }), /invalide/, JSON.stringify(extra));
  }
});

test('google : une adresse non vérifiée est refusée, champ absent compris', async () => {
  for (const extra of [{ email_verified: false }, { email_verified: undefined }, { email: '' }]) {
    const { state, req } = startLogin();
    fakeGoogle(goodClaims(extra));
    await assert.rejects(callback(req, { state, code: 'c' }), /vérifiée/, JSON.stringify(extra));
  }
  const { state, req } = startLogin();
  fakeGoogle(goodClaims({ email_verified: 'true' }));
  assert.equal((await callback(req, { state, code: 'c' })).email, 'joueuse@exemple.test');
});

test('google : la première connexion crée un compte au prénom, la suivante le retrouve', async () => {
  const { state, req } = startLogin();
  fakeGoogle(goodClaims({ sub: 'sub-premiere', given_name: 'Camille' }));
  const profile = await callback(req, { state, code: 'c' });
  const first = await auth.loginWithGoogle(profile, null);
  const again = await auth.loginWithGoogle({ ...profile, email: 'nouvelle@exemple.test' }, null);
  assert.equal(again, first);
  const user = await db.prepare('SELECT kind, pseudo, email FROM users WHERE id = ?').get(first);
  assert.deepEqual({ ...user }, { kind: 'google', pseudo: 'Camille', email: 'nouvelle@exemple.test' });
});

test('google : un invité qui se connecte garde sa fiche et son pseudo', async () => {
  const guest = await auth.createGuest('Punaiseur');
  const userId = await auth.loginWithGoogle({ sub: 'sub-invite', email: 'invite@exemple.test', name: 'Alex' }, guest);
  assert.equal(userId, guest.id);
  const user = await db.prepare('SELECT kind, pseudo FROM users WHERE id = ?').get(userId);
  assert.deepEqual({ ...user }, { kind: 'google', pseudo: 'Punaiseur' });
});
