// Tests de la connexion par Google, Apple, Microsoft, Discord et Facebook,
// chacun contre un faux fournisseur, puis des comptes et du numéro de version.
// Le serveur est réglé comme en ligne : adresse https, identifiants présents.

import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';

const ID = {
  google: 'google-de-test.apps.googleusercontent.com',
  apple: 'app.piunaise.connexion',
  microsoft: '11111111-2222-3333-4444-555555555555',
  discord: '123456789012345678',
  facebook: '987654321098765',
};
const SECRET = { google: 'secret-google', microsoft: 'secret-microsoft', discord: 'secret-discord', facebook: 'secret-facebook' };
const ADMIN = 'admin@exemple.test';

// Paire de clés jetable, à la place de la clé du compte développeur Apple.
const appleKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-connexion-'));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  PUBLIC_URL: 'https://piunaise.app',
  ADMIN_EMAILS: ADMIN,
  GOOGLE_CLIENT_ID: ID.google,
  GOOGLE_CLIENT_SECRET: SECRET.google,
  APPLE_CLIENT_ID: ID.apple,
  APPLE_TEAM_ID: 'EQUIPE1234',
  APPLE_KEY_ID: 'CLE1234567',
  APPLE_PRIVATE_KEY: appleKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  MICROSOFT_CLIENT_ID: ID.microsoft,
  MICROSOFT_CLIENT_SECRET: SECRET.microsoft,
  DISCORD_CLIENT_ID: ID.discord,
  DISCORD_CLIENT_SECRET: SECRET.discord,
  FACEBOOK_CLIENT_ID: ID.facebook,
  FACEBOOK_CLIENT_SECRET: SECRET.facebook,
  // Le .env local active la connexion simulée, interdite sur une adresse publique.
  DEV_LOGIN: '0',
});

const { config, enabledProviders, ROOT } = await import('../src/config.js');
const { db } = await import('../src/db.js');
const auth = await import('../src/auth.js');
const providers = await import('../src/providers.js');

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// ---- Faux navigateur et faux fournisseurs --------------------------------

// Réponse du serveur, réduite à ce que le code d'authentification utilise.
function fakeRes() {
  const headers = {};
  return {
    getHeader: (name) => headers[name],
    setHeader: (name, value) => { headers[name] = value; },
    cookies: () => [].concat(headers['Set-Cookie'] ?? []),
  };
}

const cookiePair = (line) => line.split(';')[0];
const reqWith = (...cookies) => ({ headers: cookies.length ? { cookie: cookies.join('; ') } : {} });

// Jeton d'identité : trois parties, la deuxième porte les champs.
const idToken = (claims) => `entete.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;

// Remplace les fournisseurs : chaque adresse appelée reçoit la réponse prévue
// pour elle, et l'appel est noté. reply = [statut, corps] ou seulement le corps.
function fakeWeb(replies) {
  const calls = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const key = url.origin + url.pathname;
    calls.push({ key, url, method: options.method ?? 'GET', headers: options.headers ?? {}, body: new URLSearchParams(options.body ?? '') });
    if (!(key in replies)) throw new Error(`adresse inattendue : ${key}`);
    const [status, body] = Array.isArray(replies[key]) ? replies[key] : [200, replies[key]];
    return new Response(JSON.stringify(body), { status });
  };
  return calls;
}

// Parcourt l'étape 1 et renvoie de quoi rejouer l'étape 2 comme un navigateur.
function startLogin(name) {
  const res = fakeRes();
  const url = new URL(providers.authUrl(name, res));
  const stateCookie = res.cookies()[0];
  return { url, state: url.searchParams.get('state'), stateCookie, req: reqWith(cookiePair(stateCookie)) };
}

const callback = (name, req, params) => providers.profileFromCallback(name, req, fakeRes(), new URLSearchParams(params));

// Connexion complète jusqu'à la fiche rendue par le fournisseur.
async function profileFrom(name, replies, extraParams = {}) {
  const { state, req } = startLogin(name);
  const calls = fakeWeb(replies);
  const profile = await callback(name, req, { state, code: 'code-recu', ...extraParams });
  return { profile, calls };
}

const TOKEN_URL = {
  google: 'https://oauth2.googleapis.com/token',
  apple: 'https://appleid.apple.com/auth/token',
  microsoft: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  discord: 'https://discord.com/api/oauth2/token',
  facebook: 'https://graph.facebook.com/oauth/access_token',
};

const googleClaims = (extra = {}) => ({
  iss: 'https://accounts.google.com', aud: ID.google, exp: inOneHour(),
  sub: 'g-1', email: 'Camille@Exemple.test', email_verified: true, given_name: 'Camille', ...extra,
});
const googleReplies = (extra) => ({ [TOKEN_URL.google]: { id_token: idToken(googleClaims(extra)) } });

// ---- Version -------------------------------------------------------------

test('version : package.json suit la convention majeure.mineure.correctif', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(config.version, pkg.version);
});

test('version : le journal des versions décrit la version courante', () => {
  const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes(`## [${config.version}] - `), `aucune section "## [${config.version}]" dans CHANGELOG.md`);
});

// ---- Parcours commun -----------------------------------------------------

test('fournisseurs : les cinq sont actifs et chacun a son bouton', () => {
  assert.deepEqual(enabledProviders, ['google', 'apple', 'microsoft', 'discord', 'facebook']);
  assert.deepEqual(providers.providerList().map((p) => p.label), ['Google', 'Apple', 'Microsoft', 'Discord', 'Facebook']);
});

test('fournisseurs : un nom inconnu est refusé', async () => {
  assert.throws(() => providers.authUrl('inconnu', fakeRes()), (err) => err instanceof auth.AuthError && err.status === 404);
  await assert.rejects(callback('inconnu', reqWith(), { state: 'x', code: 'c' }), (err) => err.status === 404);
});

test('étape 1 : chaque fournisseur reçoit sa propre adresse de retour et un état protégé', () => {
  const expected = {
    google: ['https://accounts.google.com/o/oauth2/v2/auth', 'openid email profile'],
    apple: ['https://appleid.apple.com/auth/authorize', 'name email'],
    microsoft: ['https://login.microsoftonline.com/common/oauth2/v2.0/authorize', 'openid email profile'],
    discord: ['https://discord.com/oauth2/authorize', 'identify email'],
    facebook: ['https://www.facebook.com/dialog/oauth', 'public_profile,email'],
  };
  for (const [name, [address, scope]] of Object.entries(expected)) {
    const { url, state, stateCookie } = startLogin(name);
    assert.equal(url.origin + url.pathname, address, name);
    assert.equal(url.searchParams.get('client_id'), ID[name], name);
    assert.equal(url.searchParams.get('redirect_uri'), `https://piunaise.app/auth/${name}/callback`, name);
    assert.equal(url.searchParams.get('response_type'), 'code', name);
    assert.equal(url.searchParams.get('scope'), scope, name);
    assert.ok(state.startsWith(`${name}.`) && state.length >= 32, `${name} : état trop court`);
    assert.equal(decodeURIComponent(cookiePair(stateCookie).split('=')[1]), state, name);
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(stateCookie.includes(attribute), `${name} : cookie sans ${attribute}`);
    for (const secret of Object.values(SECRET)) assert.ok(!url.href.includes(secret), `${name} : un secret part dans l'adresse`);
  }
  assert.equal(startLogin('apple').url.searchParams.get('response_mode'), 'form_post');
});

test('étape 2 : un état absent, différent ou pris chez un autre fournisseur est refusé avant tout appel', async () => {
  const { state, req } = startLogin('google');
  const calls = fakeWeb(googleReplies());
  // Dernier caractère changé pour un autre, à coup sûr différent : l'état est
  // tiré au hasard et peut déjà finir par "x".
  const altered = `${state.slice(0, -1)}${state.endsWith('x') ? 'y' : 'x'}`;
  await assert.rejects(callback('google', req, { state: altered, code: 'c' }), /expirée/);
  await assert.rejects(callback('google', reqWith(), { state, code: 'c' }), /expirée/);
  await assert.rejects(callback('google', req, { code: 'c' }), /expirée/);
  // L'état d'une connexion Google ne vaut pas pour un retour Discord.
  await assert.rejects(callback('discord', req, { state, code: 'c' }), /expirée/);
  assert.equal(calls.length, 0);
});

test('étape 2 : le cookie d\'état est effacé, un retour sans code est une annulation', async () => {
  const { state, req } = startLogin('google');
  const calls = fakeWeb(googleReplies());
  const res = fakeRes();
  await assert.rejects(providers.profileFromCallback('google', req, res, new URLSearchParams({ state, error: 'access_denied' })), /Google annulée/);
  assert.ok(res.cookies().find((line) => line.startsWith('oauth_state=')).includes('Max-Age=0'));
  assert.equal(calls.length, 0);
});

test('étape 2 : un refus ou une panne du fournisseur donne une erreur claire', async () => {
  const refused = startLogin('google');
  fakeWeb({ [TOKEN_URL.google]: [400, { error: 'invalid_grant' }] });
  await assert.rejects(callback('google', refused.req, { state: refused.state, code: 'c' }), (err) => err instanceof auth.AuthError && err.status === 502 && /refusé/.test(err.message));
  const down = startLogin('google');
  globalThis.fetch = async () => { throw new Error('réseau coupé'); };
  await assert.rejects(callback('google', down.req, { state: down.state, code: 'c' }), (err) => err instanceof auth.AuthError && /ne répond pas/.test(err.message));
});

// ---- Google --------------------------------------------------------------

test('google : le code est échangé avec le secret, l\'adresse vérifiée est retenue en minuscules', async () => {
  const { profile, calls } = await profileFrom('google', googleReplies());
  assert.deepEqual(profile, { provider: 'google', sub: 'g-1', email: 'camille@exemple.test', emailVerified: true, name: 'Camille' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body.get('code'), 'code-recu');
  assert.equal(calls[0].body.get('client_secret'), SECRET.google);
  assert.equal(calls[0].body.get('redirect_uri'), 'https://piunaise.app/auth/google/callback');
  assert.equal(calls[0].body.get('grant_type'), 'authorization_code');
});

test('google : un jeton pour une autre application, périmé, d\'un autre émetteur ou illisible est refusé', async () => {
  for (const extra of [{ aud: 'autre.apps.googleusercontent.com' }, { exp: Math.floor(Date.now() / 1000) - 10 }, { iss: 'https://accounts.exemple.test' }, { sub: '' }]) {
    await assert.rejects(profileFrom('google', googleReplies(extra)), /invalide/, JSON.stringify(extra));
  }
  await assert.rejects(profileFrom('google', { [TOKEN_URL.google]: { id_token: 'pas-un-jeton' } }), /illisible/);
});

test('google : une adresse non vérifiée n\'est pas retenue', async () => {
  for (const extra of [{ email_verified: false }, { email_verified: undefined }]) {
    const { profile } = await profileFrom('google', googleReplies(extra));
    assert.equal(profile.email, null, JSON.stringify(extra));
    assert.equal(profile.emailVerified, false);
  }
  assert.equal((await profileFrom('google', googleReplies({ email_verified: 'true' }))).profile.email, 'camille@exemple.test');
});

// ---- Apple ---------------------------------------------------------------

const appleClaims = (extra = {}) => ({
  iss: 'https://appleid.apple.com', aud: ID.apple, exp: inOneHour(),
  sub: '000123.abcdef.4567', email: 'x7k2@privaterelay.appleid.com', email_verified: 'true', ...extra,
});

test('apple : le secret envoyé est un jeton signé par la clé privée, valable cinq minutes', async () => {
  const { profile, calls } = await profileFrom('apple', { [TOKEN_URL.apple]: { id_token: idToken(appleClaims()) } }, { name: 'Léa Martin' });
  // Le prénom arrive hors du jeton, à la première connexion seulement.
  assert.deepEqual(profile, { provider: 'apple', sub: '000123.abcdef.4567', email: 'x7k2@privaterelay.appleid.com', emailVerified: true, name: 'Léa' });

  const [head, body, signature] = calls[0].body.get('client_secret').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url')), { alg: 'ES256', kid: 'CLE1234567' });
  const claims = JSON.parse(Buffer.from(body, 'base64url'));
  assert.equal(claims.iss, 'EQUIPE1234');
  assert.equal(claims.sub, ID.apple);
  assert.equal(claims.aud, 'https://appleid.apple.com');
  assert.equal(claims.exp - claims.iat, 300);
  const signed = verify('sha256', Buffer.from(`${head}.${body}`), { key: appleKeys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  assert.equal(signed, true, 'signature ES256 invalide');
});

test('apple : sans prénom le nom reste vide, et un jeton d\'un autre émetteur est refusé', async () => {
  const { profile } = await profileFrom('apple', { [TOKEN_URL.apple]: { id_token: idToken(appleClaims()) } });
  assert.equal(profile.name, '');
  await assert.rejects(profileFrom('apple', { [TOKEN_URL.apple]: { id_token: idToken(appleClaims({ iss: 'https://accounts.google.com' })) } }), /invalide/);
});

// ---- Microsoft -----------------------------------------------------------

const TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const microsoftClaims = (extra = {}) => ({
  iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, aud: ID.microsoft, exp: inOneHour(),
  sub: 'ms-sub-1', email: ADMIN, name: 'Noé Durand', ...extra,
});

test('microsoft : l\'émetteur doit porter l\'organisation du compte, et l\'adresse n\'est jamais retenue', async () => {
  const { profile, calls } = await profileFrom('microsoft', { [TOKEN_URL.microsoft]: { id_token: idToken(microsoftClaims()) } });
  assert.deepEqual(profile, { provider: 'microsoft', sub: 'ms-sub-1', email: null, emailVerified: false, name: 'Noé' });
  assert.equal(calls[0].body.get('client_secret'), SECRET.microsoft);
  for (const extra of [{ iss: 'https://login.microsoftonline.com/autre-organisation/v2.0' }, { tid: undefined }, { aud: 'autre' }]) {
    await assert.rejects(profileFrom('microsoft', { [TOKEN_URL.microsoft]: { id_token: idToken(microsoftClaims(extra)) } }), /invalide/, JSON.stringify(extra));
  }
});

// ---- Discord -------------------------------------------------------------

const DISCORD_ME = 'https://discord.com/api/users/@me';

test('discord : le jeton d\'accès sert à lire la fiche, l\'adresse compte si elle est vérifiée', async () => {
  const user = { id: '80351110224678912', username: 'nelly', global_name: 'Nelly', email: 'nelly@exemple.test', verified: true };
  const { profile, calls } = await profileFrom('discord', { [TOKEN_URL.discord]: { access_token: 'jeton-discord' }, [DISCORD_ME]: user });
  assert.deepEqual(profile, { provider: 'discord', sub: '80351110224678912', email: 'nelly@exemple.test', emailVerified: true, name: 'Nelly' });
  assert.equal(calls[0].body.get('client_secret'), SECRET.discord);
  assert.equal(calls[1].headers.Authorization, 'Bearer jeton-discord');

  const unverified = await profileFrom('discord', { [TOKEN_URL.discord]: { access_token: 't' }, [DISCORD_ME]: { ...user, verified: false, global_name: null } });
  assert.equal(unverified.profile.email, null);
  assert.equal(unverified.profile.name, 'nelly');
  await assert.rejects(profileFrom('discord', { [TOKEN_URL.discord]: {} }), /incomplète/);
});

// ---- Facebook ------------------------------------------------------------

const FACEBOOK_ME = 'https://graph.facebook.com/me';

test('facebook : le code s\'échange en GET, et l\'adresse n\'est jamais retenue', async () => {
  const user = { id: '10158000000000000', first_name: 'Inès', name: 'Inès Bernard', email: ADMIN };
  const { profile, calls } = await profileFrom('facebook', { [TOKEN_URL.facebook]: { access_token: 'jeton-facebook' }, [FACEBOOK_ME]: user });
  assert.deepEqual(profile, { provider: 'facebook', sub: '10158000000000000', email: null, emailVerified: false, name: 'Inès' });
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url.searchParams.get('code'), 'code-recu');
  assert.equal(calls[0].url.searchParams.get('client_secret'), SECRET.facebook);
  assert.equal(calls[0].url.searchParams.get('redirect_uri'), 'https://piunaise.app/auth/facebook/callback');
  assert.equal(calls[1].url.searchParams.get('fields'), 'id,first_name,name,email');
  assert.equal(calls[1].headers.Authorization, 'Bearer jeton-facebook');
});

// ---- Comptes -------------------------------------------------------------

const identitiesOf = async (userId) => (await db.prepare('SELECT provider FROM identities WHERE user_id = ? ORDER BY provider').all(userId)).map((row) => row.provider);
const userRow = async (userId) => ({ ...(await db.prepare('SELECT kind, pseudo FROM users WHERE id = ?').get(userId)) });

// Ouvre une session et renvoie le joueur tel que le serveur le voit ensuite.
async function sessionOf(userId) {
  const res = fakeRes();
  await auth.createSession(res, userId);
  return auth.currentUser(reqWith(cookiePair(res.cookies()[0])));
}

test('comptes : la première connexion crée un compte au prénom, la suivante le retrouve', async () => {
  const profile = { provider: 'google', sub: 'compte-1', email: 'lou@exemple.test', name: 'Lou' };
  const first = await auth.loginWithProvider(profile, null);
  assert.equal(await auth.loginWithProvider(profile, null), first);
  assert.deepEqual(await userRow(first), { kind: 'google', pseudo: 'Lou' });
  assert.deepEqual(await identitiesOf(first), ['google']);
  const homonym = await auth.loginWithProvider({ provider: 'discord', sub: 'compte-1-bis', email: null, name: 'Lou' }, null);
  assert.equal((await userRow(homonym)).pseudo, 'Lou 2');
});

test('comptes : un invité qui se connecte garde sa fiche et son pseudo, quel que soit le fournisseur', async () => {
  const guest = await auth.createGuest('Punaiseur');
  const userId = await auth.loginWithProvider({ provider: 'apple', sub: 'compte-2', email: null, name: 'Alex' }, guest);
  assert.equal(userId, guest.id);
  assert.deepEqual(await userRow(userId), { kind: 'google', pseudo: 'Punaiseur' });
  const session = await sessionOf(userId);
  assert.deepEqual(auth.publicUser(session), { id: userId, pseudo: 'Punaiseur', kind: 'member', providers: ['apple'], isAdmin: false });
});

test('comptes : un joueur connecté relie un second fournisseur à son compte', async () => {
  const userId = await auth.loginWithProvider({ provider: 'google', sub: 'compte-3', email: 'sam@exemple.test', name: 'Sam' }, null);
  const linked = await auth.loginWithProvider({ provider: 'apple', sub: 'compte-3-apple', email: null, name: 'Samuel' }, await sessionOf(userId));
  assert.equal(linked, userId);
  assert.deepEqual(await identitiesOf(userId), ['apple', 'google']);
  // L'une ou l'autre connexion ouvre ensuite le même compte.
  assert.equal(await auth.loginWithProvider({ provider: 'apple', sub: 'compte-3-apple', email: null, name: '' }, null), userId);
  assert.deepEqual((await sessionOf(userId)).providers.sort(), ['apple', 'google']);
});

test('comptes : la même adresse vérifiée chez un autre fournisseur rejoint le compte existant', async () => {
  const owner = await auth.loginWithProvider({ provider: 'google', sub: 'compte-4', email: 'zoe@exemple.test', name: 'Zoé' }, null);
  const viaDiscord = await auth.loginWithProvider({ provider: 'discord', sub: 'compte-4-discord', email: 'zoe@exemple.test', name: 'zozo' }, null);
  assert.equal(viaDiscord, owner);
  // Sans adresse garantie, pas de rapprochement : un compte à part.
  const viaMicrosoft = await auth.loginWithProvider({ provider: 'microsoft', sub: 'compte-4-ms', email: null, name: 'Zoé' }, null);
  assert.notEqual(viaMicrosoft, owner);
});

test('comptes : une connexion déjà prise ou un doublon de fournisseur est refusé', async () => {
  const first = await auth.loginWithProvider({ provider: 'google', sub: 'compte-5', email: null, name: 'Eve' }, null);
  const second = await auth.loginWithProvider({ provider: 'google', sub: 'compte-6', email: null, name: 'Tom' }, null);
  // La connexion de Tom ne peut pas être reliée au compte d'Eve.
  await assert.rejects(auth.loginWithProvider({ provider: 'google', sub: 'compte-6', email: null, name: 'Tom' }, await sessionOf(first)), { status: 409 });
  // Eve ne peut pas relier un second compte Google.
  await assert.rejects(auth.loginWithProvider({ provider: 'google', sub: 'compte-7', email: null, name: 'Eve' }, await sessionOf(first)), { status: 409 });
  assert.deepEqual(await identitiesOf(second), ['google']);
});

test('admin : seule une adresse vérifiée ouvre la page admin', async () => {
  const viaGoogle = await auth.loginWithProvider({ provider: 'google', sub: 'admin-1', email: ADMIN, name: 'Chef' }, null);
  assert.equal(auth.isAdmin(await sessionOf(viaGoogle)), true);
  // Microsoft annonce la même adresse sans la garantir : elle a été écartée à l'étape 2.
  const { profile } = await profileFrom('microsoft', { [TOKEN_URL.microsoft]: { id_token: idToken(microsoftClaims({ sub: 'admin-ms' })) } });
  const viaMicrosoft = await auth.loginWithProvider(profile, null);
  assert.notEqual(viaMicrosoft, viaGoogle);
  assert.equal(auth.isAdmin(await sessionOf(viaMicrosoft)), false);
  assert.equal(auth.isAdmin(await sessionOf((await auth.createGuest('Curieux')).id)), false);
});

test('pseudo : la disponibilité se lit pendant la saisie', async () => {
  const guest = await auth.createGuest('Géographe');
  assert.deepEqual(await auth.pseudoAvailability('Nouveau venu'), { available: true, message: 'Ce pseudo est libre.' });
  assert.deepEqual(await auth.pseudoAvailability('  GÉOGRAPHE '), { available: false, message: 'Ce pseudo est déjà pris.' });
  assert.equal((await auth.pseudoAvailability('Géographe', guest.id)).available, true);
  assert.equal((await auth.pseudoAvailability('a')).available, false);
  assert.equal((await auth.pseudoAvailability('<script>')).available, false);
  assert.equal((await auth.pseudoAvailability(null)).available, false);
});
