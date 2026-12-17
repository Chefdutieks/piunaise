// Piùnaise : serveur HTTP sans dépendance. Sert l'interface, l'API du jeu,
// la connexion par Google, Apple et les autres fournisseurs, et les tuiles de
// carte mises en cache.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { adminOverview, createPin, removePin, updatePin } from './src/admin.js';
import { stampAssets } from './src/assets.js';
import {
  AuthError, createGuest, createSession, currentUser, destroySession, devProfile, forgetSession,
  isAdmin, listPlayers, loginWithProvider, mergePlayers, mergePreview, pseudoAvailability, pseudoOf, publicUser,
  purgeExpiredSessions, renameUser,
} from './src/auth.js';
import { deviceOf, logLine, overview, purgeOldEvents, recentEvents, track, visitorOf } from './src/events.js';
import { scheduleBackups } from './src/backup.js';
import { config, enabledProviders, ROOT } from './src/config.js';
import { authUrl, profileFromCallback, providerLabel, providerList } from './src/providers.js';
import { db, seedCatalog } from './src/db.js';
import { cleanCode, createRoom, joinRoom, leaveRoom, purgeOldRooms, roomState, setSettings, startRoom, submitLiveGuess } from './src/live.js';
import { franceBoard, getFranceState, seedFrance, submitFrance } from './src/france.js';
import { ensureDaily, GameError, getState, practiceOf, purgeOldPractice, startPractice, submitGuess, todayStr } from './src/game.js';
import { clientIp as readClientIp, decoded, pathOf } from './src/request.js';
import { invalidateLeaderboard, leaderboard } from './src/leaderboard.js';
import { rumLines } from './src/rum.js';
import { statsFor } from './src/stats.js';
import { getTile, initTileCache, TILE_HEADERS, tileCacheBytes, warmTileCache } from './src/tiles.js';

const MAX_BODY_BYTES = 16 * 1024;

const STATIC_ROOTS = [
  { prefix: '/vendor/maplibre/', dir: join(ROOT, 'node_modules', 'maplibre-gl', 'dist'), cache: 'public, max-age=604800' },
  { prefix: '/vendor/bricolage/', dir: join(ROOT, 'node_modules', '@fontsource-variable', 'bricolage-grotesque', 'files'), cache: 'public, max-age=604800' },
  // Villes et îles de la vue du monde. Ces fichiers ne changent que quand on
  // les reconstruit : le navigateur les garde une journée sans redemander.
  { prefix: '/monde/', dir: join(ROOT, 'public', 'monde'), cache: 'public, max-age=86400' },
  // no-cache = revalidation par ETag : une mise à jour du jeu est vue tout de
  // suite, et un fichier inchangé coûte une réponse 304 vide.
  { prefix: '/', dir: join(ROOT, 'public'), cache: 'no-cache' },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

// La page admin charge une carte avec étiquettes directement chez le
// fournisseur : c'est la seule origine externe autorisée.
const mapOrigin = new URL(config.tiles.adminStyleUrl).origin;
const CSP = [
  "default-src 'self'",
  `img-src 'self' data: blob: ${mapOrigin}`,
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  `connect-src 'self' ${mapOrigin}`,
  // MapLibre dessine la carte dans un worker créé depuis un blob.
  "worker-src 'self' blob:",
  "child-src blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

// ---- Outils HTTP ---------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function redirect(res, location, status = 302) {
  res.writeHead(status, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Requête trop lourde.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req) {
  if (!(req.headers['content-type'] || '').includes('application/json')) throw new HttpError(415, 'JSON attendu.');
  const text = await readBody(req);
  try {
    const body = JSON.parse(text || '{}');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('objet attendu');
    return body;
  } catch {
    throw new HttpError(400, 'JSON invalide.');
  }
}

// Une requête qui modifie des données doit venir de la page du jeu.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host || origin === new URL(config.publicUrl).origin;
  } catch {
    return false;
  }
}

const clientIp = (req) => readClientIp(req, config.trustProxy);

// Tuiles qu'un même visiteur peut faire télécharger chez le fournisseur en
// une minute. Un dévoilement en demande une dizaine au plus.
const TILE_FETCHES_PER_MINUTE = 180;

const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const stamp = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.reset < stamp) {
    bucket = { count: 0, reset: stamp + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > max) throw new HttpError(429, 'Trop de requêtes. Réessaie dans un instant.');
}

// Qui fait l'action, pour le suivi : le joueur connecté s'il y en a un, et
// l'empreinte anonyme du visiteur pour la journée.
const whoIs = (ctx) => ({ user: ctx.user, visitor: visitorOf(clientIp(ctx.req), ctx.req.headers['user-agent'] || '') });

// Nom d'une partie dans le suivi : "jour" pour la partie du jour, "essai" sinon.
const gameKind = (state) => (state.practice ? 'essai' : 'jour');

function requireUser(ctx) {
  if (!ctx.user) throw new HttpError(401, 'Choisis un pseudo pour jouer.');
  return ctx.user;
}

function requireAdmin(ctx) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'Réservé à l\'admin.');
  return ctx.user;
}

// ---- Fichiers statiques --------------------------------------------------

// Trouve le fichier servi à une adresse, sans jamais sortir de son dossier.
async function resolveStatic(pathname) {
  const root = STATIC_ROOTS.find((r) => pathname.startsWith(r.prefix));
  const wanted = decoded(pathname.slice(root.prefix.length));
  if (wanted === null) throw new HttpError(400, 'Adresse invalide.');
  const file = normalize(join(root.dir, wanted));
  if (file !== root.dir && !file.startsWith(root.dir + sep)) throw new HttpError(404, 'Introuvable.');
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new HttpError(404, 'Introuvable.');
  }
  if (!info.isFile()) throw new HttpError(404, 'Introuvable.');
  return { root, file, info };
}

// Empreinte du contenu d'un fichier de la page, calculée une fois par
// version du fichier. Elle entre dans son adresse : voir src/assets.js.
const stamps = new Map();
async function assetStamp(pathname) {
  let found;
  try {
    found = await resolveStatic(pathname);
  } catch {
    return null;
  }
  const key = `${found.file}:${found.info.size}:${found.info.mtimeMs}`;
  if (!stamps.has(key)) stamps.set(key, createHash('sha256').update(await readFile(found.file)).digest('hex').slice(0, 10));
  return stamps.get(key);
}

async function serveStatic(req, res, pathname) {
  const wanted = pathname === '/' || pathname === '/admin' ? '/index.html' : pathname;
  const { root, file, info } = await resolveStatic(wanted);
  const type = MIME[extname(file)] || 'application/octet-stream';

  // Une page HTML part avec l'empreinte de chacun de ses fichiers dans leur
  // adresse. Elle n'est jamais gardée en cache, donc elle pointe toujours
  // sur la bonne version de app.js et de style.css.
  if (extname(file) === '.html') {
    const body = Buffer.from(await stampAssets(await readFile(file, 'utf8'), assetStamp));
    const etag = `W/"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: etag };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  const etag = `W/"${info.size}-${Math.round(info.mtimeMs)}"`;
  const headers = { 'Content-Type': type, 'Cache-Control': root.cache, ETag: etag };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': info.size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  // Un fichier retiré entre la lecture de sa taille et son envoi : la réponse
  // est coupée, le serveur continue.
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

// ---- Routes --------------------------------------------------------------

// Ouvre une session pour l'identité donnée. Un invité déjà en jeu garde
// son historique, d'où le classement à recalculer.
async function signIn(ctx, profile) {
  const userId = await loginWithProvider(profile, ctx.user);
  await forgetSession(ctx.req);
  await createSession(ctx.res, userId);
  invalidateLeaderboard();
  const before = ctx.user ? (ctx.user.kind === 'guest' ? 'invité' : 'compte') : 'personne';
  await track('connexion', { ...whoIs(ctx), user: { id: userId, pseudo: await pseudoOf(userId) } }, { fournisseur: profile.provider, avant: before });
}

// Une connexion ratée ramène à la page de connexion avec un message, jamais
// à une page d'erreur brute.
async function loginFailed(ctx, name, err) {
  if (!(err instanceof AuthError)) console.error(`connexion ${name} :`, err);
  const message = err instanceof AuthError ? err.message : `La connexion ${providerLabel(name)} a échoué.`;
  await track('connexion_echec', whoIs(ctx), { fournisseur: name, raison: message });
  redirect(ctx.res, `/?erreur=${encodeURIComponent(message)}`);
}

const routes = [
  // La version sert à vérifier, après une mise en ligne, quel code tourne.
  ['GET', /^\/healthz$/, (ctx) => sendJson(ctx.res, 200, { ok: true, version: config.version })],

  ['GET', /^\/api\/me$/, async (ctx) => {
    // ?visite=1 : la page vient de s'ouvrir. Les rappels faits quand l'onglet
    // revient au premier plan ne comptent pas comme une visite.
    if (ctx.url.searchParams.has('visite')) {
      const { device, os, browser } = deviceOf(ctx.req.headers['user-agent']);
      await track('visite', whoIs(ctx), { appareil: device, systeme: os, navigateur: browser });
    }
    sendJson(ctx.res, 200, {
      user: publicUser(ctx.user),
      version: config.version,
      providers: providerList(),
      devLogin: config.devLogin,
      today: todayStr(),
      attribution: config.tiles.attribution,
      adminStyleUrl: isAdmin(ctx.user) ? config.tiles.adminStyleUrl : null,
    });
  }],

  ['POST', /^\/api\/guest$/, async (ctx) => {
    if (ctx.user) throw new HttpError(409, 'Tu es déjà connecté.');
    rateLimit(`guest:${clientIp(ctx.req)}`, 20, 3600e3);
    const body = await readJson(ctx.req);
    const guest = await createGuest(body.pseudo);
    await createSession(ctx.res, guest.id);
    await track('inscription', { ...whoIs(ctx), user: guest }, { type: 'invité' });
    sendJson(ctx.res, 201, { user: guest });
  }],

  ['POST', /^\/api\/pseudo$/, async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx.req);
    const pseudo = await renameUser(user.id, body.pseudo);
    invalidateLeaderboard();
    await track('pseudo_change', whoIs(ctx), { ancien: user.pseudo, nouveau: pseudo });
    sendJson(ctx.res, 200, { user: { ...publicUser(user), pseudo } });
  }],

  ['POST', /^\/api\/logout$/, async (ctx) => {
    await destroySession(ctx.req, ctx.res);
    if (ctx.user) await track('deconnexion', whoIs(ctx));
    sendJson(ctx.res, 200, { ok: true });
  }],

  // Événements que seul le navigateur connaît : un résultat copié, une
  // erreur de la page. Les types et les champs acceptés sont fixés ici.
  ['POST', /^\/api\/event$/, async (ctx) => {
    rateLimit(`event:${clientIp(ctx.req)}`, 40, 60e3);
    const body = await readJson(ctx.req);
    const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : undefined);
    if (body.type === 'partage') {
      await track('partage', whoIs(ctx));
    } else if (body.type === 'erreur_page') {
      await track('erreur_page', whoIs(ctx), {
        message: text(body.message, 300),
        fichier: text(body.fichier, 120),
        ligne: Number.isInteger(body.ligne) ? body.ligne : undefined,
        ...deviceOf(ctx.req.headers['user-agent']),
      });
    } else {
      throw new HttpError(400, 'Événement inconnu.');
    }
    sendJson(ctx.res, 200, { ok: true });
  }],

  // Mesures prises dans le navigateur : affichage, réactivité, durée des
  // appels vue du joueur. Elles ne vont qu'au journal, jamais en base.
  // La page les envoie quand l'onglet passe à l'arrière-plan : la réponse
  // n'est lue par personne, d'où le 204 sans contenu.
  ['POST', /^\/api\/rum$/, async (ctx) => {
    rateLimit(`rum:${clientIp(ctx.req)}`, 30, 60e3);
    const body = await readJson(ctx.req);
    let batch;
    try {
      batch = rumLines(body, { ...deviceOf(ctx.req.headers['user-agent']), ...whoIs(ctx), version: config.version });
    } catch (err) {
      if (err instanceof RangeError) throw new HttpError(400, 'Mesures refusées.');
      throw err;
    }
    for (const [type, fields] of batch.lines) logLine(type, fields);
    ctx.res.writeHead(204);
    ctx.res.end();
  }],

  // Dit pendant la saisie si un pseudo est libre. Les pseudos sont publics
  // dans le classement : cette réponse n'apprend rien de plus.
  ['GET', /^\/api\/pseudo-libre$/, async (ctx) => {
    rateLimit(`pseudo:${clientIp(ctx.req)}`, 240, 60e3);
    sendJson(ctx.res, 200, await pseudoAvailability(ctx.url.searchParams.get('pseudo'), ctx.user?.id ?? null));
  }],

  // Connexion par un fournisseur, étape 1 : départ vers Google, Apple...
  ['GET', /^\/auth\/([a-z]+)$/, async (ctx, name) => {
    try {
      const address = authUrl(name, ctx.res);
      await track('connexion_depart', whoIs(ctx), { fournisseur: name });
      redirect(ctx.res, address);
    } catch (err) {
      await loginFailed(ctx, name, err);
    }
  }],

  // Étape 2 : retour du fournisseur avec un code à échanger.
  ['GET', /^\/auth\/([a-z]+)\/callback$/, async (ctx, name) => {
    try {
      await signIn(ctx, await profileFromCallback(name, ctx.req, ctx.res, ctx.url.searchParams));
      redirect(ctx.res, `/?connexion=${name}`);
    } catch (err) {
      await loginFailed(ctx, name, err);
    }
  }],

  // Apple renvoie le joueur par un formulaire POST parti de son propre site.
  // Le navigateur n'y joint aucun cookie du jeu, donc ni le jeton d'état ni
  // la session. Le serveur rejoue la même demande en GET : cette fois les
  // cookies suivent, et l'étape 2 habituelle fait toutes les vérifications.
  ['POST', /^\/auth\/apple\/callback$/, async (ctx) => {
    const form = new URLSearchParams(await readBody(ctx.req));
    const query = new URLSearchParams();
    for (const key of ['code', 'state', 'error']) if (form.get(key)) query.set(key, form.get(key));
    try {
      // Prénom donné par Apple à la première connexion seulement.
      const firstName = JSON.parse(form.get('user') || '{}')?.name?.firstName;
      if (typeof firstName === 'string') query.set('name', firstName.slice(0, 40));
    } catch {
      // Champ absent ou illisible : le compte recevra un pseudo par défaut.
    }
    redirect(ctx.res, `/auth/apple/callback?${query}`, 303);
  }],

  // Connexion simulée, refusée (404) sans DEV_LOGIN=1.
  ['POST', /^\/api\/dev-login$/, async (ctx) => {
    const body = await readJson(ctx.req);
    await signIn(ctx, devProfile(body.email));
    sendJson(ctx.res, 200, { ok: true });
  }],

  ['GET', /^\/api\/daily$/, async (ctx) => {
    const user = requireUser(ctx);
    // ?partie=<clé> rouvre une partie d'essai du joueur, sinon la daily du jour.
    const key = ctx.url.searchParams.get('partie');
    const date = key && await practiceOf(key, user.id) ? key : todayStr();
    // ?apercu=1 : où en est le joueur, sans rien dévoiler. Aucun chrono ne
    // démarre. C'est ce que lit la page d'accueil.
    if (ctx.url.searchParams.has('apercu')) {
      const state = await getState(user.id, date, { open: false });
      // Où en sont les autres joueurs aujourd'hui. Lu ici plutôt que par
      // /api/leaderboard, qui note chaque appel comme une consultation du
      // classement par le joueur.
      const { rows } = await leaderboard('day', todayStr(), user.id);
      const leader = rows[0] ? { pseudo: rows[0].pseudo, score: rows[0].score } : null;
      sendJson(ctx.res, 200, { ...state, board: { players: rows.length, leader } });
      return;
    }
    const state = await getState(user.id, date);
    // Un lieu affiché pour la première fois. Un rechargement de page le
    // retrouve déjà ouvert, et ne compte pas.
    if (state.current?.firstShown) {
      const place = { partie: gameKind(state), lieu: state.current.idx + 1, titre: state.current.title, type: state.current.category };
      await track(state.current.idx === 0 ? 'partie_debut' : 'lieu_affiche', whoIs(ctx), place);
    }
    sendJson(ctx.res, 200, state);
  }],

  // Partie d'essai : 13 nouveaux lieux, hors classement, autant de fois qu'on veut.
  ['POST', /^\/api\/practice$/, async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(`practice:${user.id}`, 40, 3600e3);
    const state = await getState(user.id, await startPractice(user.id));
    await track('partie_debut', whoIs(ctx), { partie: 'essai', lieu: 1, titre: state.current.title, type: state.current.category });
    sendJson(ctx.res, 201, state);
  }],

  // Mode Live : salon entre amis. Les pages du salon relisent son état
  // chaque seconde, d'où une limite large sur la lecture.
  ['POST', /^\/api\/live$/, async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(`live-create:${user.id}`, 20, 3600e3);
    const code = await createRoom(user.id);
    await track('salon_ouvert', whoIs(ctx), { salon: code });
    sendJson(ctx.res, 201, await roomState(user.id, code));
  }],

  ['POST', /^\/api\/live\/([A-Za-z]{4})\/join$/, async (ctx, code) => {
    const user = requireUser(ctx);
    rateLimit(`live-join:${user.id}`, 30, 600e3);
    await joinRoom(user.id, cleanCode(code));
    await track('salon_rejoint', whoIs(ctx), { salon: cleanCode(code) });
    sendJson(ctx.res, 200, await roomState(user.id, cleanCode(code)));
  }],

  ['POST', /^\/api\/live\/([A-Za-z]{4})\/leave$/, async (ctx, code) => {
    const user = requireUser(ctx);
    await leaveRoom(user.id, cleanCode(code));
    sendJson(ctx.res, 200, { ok: true });
  }],

  ['POST', /^\/api\/live\/([A-Za-z]{4})\/settings$/, async (ctx, code) => {
    const user = requireUser(ctx);
    rateLimit(`live-settings:${user.id}`, 60, 60e3);
    await setSettings(user.id, cleanCode(code), await readJson(ctx.req));
    sendJson(ctx.res, 200, await roomState(user.id, cleanCode(code)));
  }],

  ['POST', /^\/api\/live\/([A-Za-z]{4})\/start$/, async (ctx, code) => {
    const user = requireUser(ctx);
    await startRoom(user.id, cleanCode(code));
    const state = await roomState(user.id, cleanCode(code));
    await track('partie_debut', whoIs(ctx), { partie: 'live', salon: state.code, joueurs: state.players.length, ...state.settings });
    sendJson(ctx.res, 200, state);
  }],

  ['GET', /^\/api\/live\/([A-Za-z]{4})$/, async (ctx, code) => {
    const user = requireUser(ctx);
    rateLimit(`live-read:${user.id}`, 300, 60e3);
    sendJson(ctx.res, 200, await roomState(user.id, cleanCode(code)));
  }],

  ['POST', /^\/api\/live\/([A-Za-z]{4})\/guess$/, async (ctx, code) => {
    const user = requireUser(ctx);
    rateLimit(`guess:${user.id}`, 60, 60e3);
    const body = await readJson(ctx.req);
    const placed = body.lat != null && body.lng != null;
    await submitLiveGuess(user.id, cleanCode(code), body.idx, placed ? Number(body.lat) : null, placed ? Number(body.lng) : null);
    const state = await roomState(user.id, cleanCode(code));
    const answer = state.game.done.at(-1);
    await track('reponse', whoIs(ctx), {
      partie: 'live',
      salon: state.code,
      lieu: answer.idx + 1,
      titre: answer.title,
      type: answer.category,
      manque: answer.missed,
      points: answer.points,
    });
    sendJson(ctx.res, 200, state);
  }],

  ['POST', /^\/api\/guess$/, async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(`guess:${user.id}`, 60, 60e3);
    const body = await readJson(ctx.req);
    // Sans lat ni lng : le temps s'est écoulé avant qu'une punaise soit posée.
    const placed = body.lat != null && body.lng != null;
    const finished = await submitGuess(user.id, String(body.date), body.idx, placed ? Number(body.lat) : null, placed ? Number(body.lng) : null);
    if (finished) invalidateLeaderboard();
    // open: false : le pin suivant reste caché, son chrono n'a pas démarré.
    const state = await getState(user.id, String(body.date), { open: false });
    const answer = state.done.at(-1);
    await track('reponse', whoIs(ctx), {
      partie: gameKind(state),
      lieu: answer.idx + 1,
      titre: answer.title,
      type: answer.category,
      manque: answer.missed,
      km: answer.missed ? undefined : Math.round(answer.distKm),
      points: answer.points,
      secondes: Math.round(answer.seconds * 10) / 10,
      lat: answer.guess ? Math.round(answer.guess.lat * 1000) / 1000 : undefined,
      lng: answer.guess ? Math.round(answer.guess.lng * 1000) / 1000 : undefined,
    });
    if (finished) {
      await track('partie_fin', whoIs(ctx), { partie: gameKind(state), score: state.score, maximum: state.maxScore, secondes: Math.round(state.seconds) });
    }
    sendJson(ctx.res, 200, state);
  }],

  // Mode France : une partie par jour sur la carte de France, à part de la
  // partie Classique. ?apercu=1 lit où en est le joueur sans rien dévoiler.
  ['GET', /^\/api\/france$/, async (ctx) => {
    const user = requireUser(ctx);
    if (ctx.url.searchParams.has('apercu')) {
      const state = await getFranceState(user.id, todayStr(), { open: false });
      const { rows } = await franceBoard(todayStr(), user.id);
      const leader = rows[0] ? { pseudo: rows[0].pseudo, score: rows[0].score } : null;
      sendJson(ctx.res, 200, { ...state, board: { players: rows.length, leader } });
      return;
    }
    const state = await getFranceState(user.id, todayStr());
    if (state.current?.firstShown) {
      const place = { partie: 'france', lieu: state.current.idx + 1, titre: state.current.title, type: state.current.category };
      await track(state.current.idx === 0 ? 'partie_debut' : 'lieu_affiche', whoIs(ctx), place);
    }
    sendJson(ctx.res, 200, state);
  }],

  ['POST', /^\/api\/france$/, async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(`guess:${user.id}`, 60, 60e3);
    const body = await readJson(ctx.req);
    const placed = body.lat != null && body.lng != null;
    const finished = await submitFrance(user.id, String(body.date), body.idx, placed ? Number(body.lat) : null, placed ? Number(body.lng) : null);
    const state = await getFranceState(user.id, String(body.date), { open: false });
    const answer = state.done.at(-1);
    await track('reponse', whoIs(ctx), {
      partie: 'france',
      lieu: answer.idx + 1,
      titre: answer.title,
      type: answer.category,
      manque: answer.missed,
      km: answer.missed ? undefined : Math.round(answer.distKm),
      points: answer.points,
      secondes: Math.round(answer.seconds * 10) / 10,
      lat: answer.guess ? Math.round(answer.guess.lat * 1000) / 1000 : undefined,
      lng: answer.guess ? Math.round(answer.guess.lng * 1000) / 1000 : undefined,
    });
    if (finished) {
      await track('partie_fin', whoIs(ctx), { partie: 'france', score: state.score, maximum: state.maxScore, secondes: Math.round(state.seconds) });
    }
    sendJson(ctx.res, 200, state);
  }],

  ['GET', /^\/api\/leaderboard$/, async (ctx) => {
    const scope = ctx.url.searchParams.get('scope');
    const board = scope === 'france'
      ? await franceBoard(todayStr(), ctx.user?.id ?? null)
      : await leaderboard(scope, todayStr(), ctx.user?.id ?? null);
    await track('classement', whoIs(ctx), { vue: board.scope });
    sendJson(ctx.res, 200, board);
  }],

  // Statistiques par thème : le tableau de bord du joueur, la moyenne de
  // tous les joueurs et un classement par thème.
  ['GET', /^\/api\/stats$/, async (ctx) => {
    const stats = await statsFor(ctx.user?.id ?? null);
    await track('stats', whoIs(ctx), { vue: ctx.url.searchParams.get('vue') === 'theme' ? 'theme' : 'joueur' });
    sendJson(ctx.res, 200, stats);
  }],

  // Suivi : chiffres des 14 derniers jours et détail de la partie du jour.
  ['GET', /^\/api\/admin\/suivi$/, async (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, await overview());
  }],

  // Suivi : les derniers événements, filtrés par type ou par pseudo.
  ['GET', /^\/api\/admin\/evenements$/, async (ctx) => {
    requireAdmin(ctx);
    const query = ctx.url.searchParams;
    sendJson(ctx.res, 200, { events: await recentEvents({ type: query.get('type'), search: query.get('pseudo'), before: query.get('avant') }) });
  }],

  ['GET', /^\/api\/admin\/joueurs$/, async (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { players: await listPlayers() });
  }],

  // Fusion de deux fiches : "from" est versée dans "into", puis supprimée.
  // Avec apercu: true, la réponse décrit la fusion sans rien écrire.
  ['POST', /^\/api\/admin\/fusion$/, async (ctx) => {
    requireAdmin(ctx);
    const body = await readJson(ctx.req);
    const fromId = Number(body.from);
    const intoId = Number(body.into);
    if (!Number.isInteger(fromId) || !Number.isInteger(intoId)) throw new HttpError(400, 'Fiches invalides.');
    if (body.apercu) {
      sendJson(ctx.res, 200, { plan: await mergePreview(fromId, intoId) });
      return;
    }
    const plan = await mergePlayers(fromId, intoId);
    invalidateLeaderboard();
    await track('fusion', whoIs(ctx), {
      de: plan.from.pseudo,
      vers: plan.into.pseudo,
      parties_reprises: plan.kept.length,
      parties_perdues: plan.lost.length,
      connexions: plan.providers.join(' ') || undefined,
    });
    sendJson(ctx.res, 200, { plan });
  }],

  ['GET', /^\/api\/admin\/pins$/, async (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { ...(await adminOverview()), tileCacheBytes: tileCacheBytes() });
  }],

  ['POST', /^\/api\/admin\/pins$/, async (ctx) => {
    const admin = requireAdmin(ctx);
    const id = await createPin(await readJson(ctx.req), admin.id);
    sendJson(ctx.res, 201, { id });
  }],

  ['PUT', /^\/api\/admin\/pins\/(\d+)$/, async (ctx, id) => {
    requireAdmin(ctx);
    await updatePin(Number(id), await readJson(ctx.req));
    sendJson(ctx.res, 200, { ok: true });
  }],

  ['DELETE', /^\/api\/admin\/pins\/(\d+)$/, async (ctx, id) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { outcome: await removePin(Number(id)) });
  }],

  ['GET', /^\/tiles\/(\d+)\/(\d+)\/(\d+)\.pbf$/, async (ctx, z, x, y) => {
    // Une tuile déjà sur le disque ne coûte rien. Chaque tuile à aller
    // chercher chez le fournisseur compte : sans limite, un script faisait du
    // NUC un relais ouvert, jusqu'à le faire bloquer par le fournisseur.
    const tile = await getTile(Number(z), Number(x), Number(y), () => rateLimit(`tuile:${clientIp(ctx.req)}`, TILE_FETCHES_PER_MINUTE, 60e3));
    const cacheState = { 'Cache-Control': TILE_HEADERS['Cache-Control'], 'X-Tile-Cache': tile.cached ? 'hit' : 'miss' };
    // Tuile vide (pleine mer à fort zoom) : 204, que la carte dessine sans rien.
    if (tile.buffer.length === 0) {
      ctx.res.writeHead(204, cacheState);
      ctx.res.end();
      return;
    }
    ctx.res.writeHead(200, { ...TILE_HEADERS, ...cacheState, 'Content-Length': tile.buffer.length });
    ctx.res.end(tile.buffer);
  }],
];

async function handle(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);

  const url = new URL(req.url, 'http://local');
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  // Seule exception : le retour d'Apple, un POST parti de son site. Il ne
  // modifie rien et ne fait que renvoyer vers l'étape 2, protégée par le
  // jeton d'état.
  const appleReturn = req.method === 'POST' && url.pathname === '/auth/apple/callback';
  if (mutating && !appleReturn && !sameOrigin(req)) throw new HttpError(403, 'Origine refusée.');

  for (const [method, pattern, handler] of routes) {
    const match = pattern.exec(url.pathname);
    if (!match || method !== req.method) continue;
    const user = await currentUser(req);
    // Gardé pour la ligne de journal écrite à la fin de la requête.
    req.player = user;
    await handler({ req, res, url, user }, ...match.slice(1));
    return;
  }
  const dynamic = ['/api/', '/auth/', '/tiles/'].some((p) => url.pathname.startsWith(p));
  if (dynamic || !['GET', 'HEAD'].includes(req.method)) throw new HttpError(404, 'Introuvable.');
  await serveStatic(req, res, url.pathname);
}

// Fichiers de la page et tuiles de carte : des dizaines par écran. Ils
// n'entrent au journal qu'en cas d'échec, ou avec LOG_LEVEL=debug. L'envoi
// des mesures de la page aussi : ses lignes "rum_" suffisent.
const isQuiet = (path) => path.startsWith('/tiles/') || path === '/healthz' || path === '/api/rum'
  || !['/api/', '/auth/'].some((p) => path.startsWith(p));

const server = createServer((req, res) => {
  const started = performance.now();
  // Le chemin seul, sans ses paramètres : l'adresse de retour d'une connexion
  // porte un code à usage unique, qui n'a rien à faire dans un journal.
  const path = pathOf(req.url);
  // Adresse illisible, comme "//" : refusée ici. Cette fonction n'est pas
  // protégée par le catch de handle(), une erreur y arrêtait le processus.
  if (path === null) {
    sendJson(res, 400, { error: 'Adresse invalide.' });
    return;
  }
  res.on('finish', () => {
    if (isQuiet(path) && res.statusCode < 400 && config.logLevel !== 'debug') return;
    logLine('http', {
      methode: req.method,
      chemin: path,
      statut: res.statusCode,
      ms: Math.round(performance.now() - started),
      joueur: req.player?.id,
      pseudo: req.player?.pseudo,
    });
  });
  handle(req, res).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) {
      console.error(`${req.method} ${path} :`, err);
      track('erreur_serveur', { user: req.player ?? null }, { methode: req.method, chemin: path, message: String(err.message).slice(0, 300) });
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, status, { error: status >= 500 && !(err instanceof GameError) ? 'Erreur du serveur.' : err.message });
  });
});

// ---- Démarrage -----------------------------------------------------------

const seeded = await seedCatalog();
if (seeded) console.log(`catalogue : ${seeded} lieux chargés`);
const seededFrance = await seedFrance();
if (seededFrance) console.log(`mode France : ${seededFrance} lieux chargés`);
const daily = await ensureDaily(todayStr());
await purgeOldPractice();
await purgeOldRooms();
await purgeExpiredSessions();
// Une purge ratée (base injoignable un instant) se retente à l'heure suivante.
setInterval(() => {
  purgeOldPractice().catch((err) => console.error(`purge des parties d'essai impossible : ${err.message}`));
  purgeOldRooms().catch((err) => console.error(`purge des salons impossible : ${err.message}`));
  purgeExpiredSessions().catch((err) => console.error(`purge des sessions impossible : ${err.message}`));
  purgeOldEvents().catch((err) => console.error(`purge du suivi impossible : ${err.message}`));
}, 3600e3).unref();
await scheduleBackups();
setInterval(() => buckets.clear(), 3600e3).unref();

initTileCache()
  .then(({ bytes, rewritten }) => {
    if (rewritten) console.log(`cache de tuiles : ${rewritten} tuiles allégées de leurs noms de lieux`);
    console.log(`cache de tuiles : ${(bytes / 1048576).toFixed(1)} Mo`);
    return warmTileCache();
  })
  .then((fetched) => {
    if (fetched) console.log(`cache de tuiles : ${fetched} tuiles de la vue du monde préchargées`);
  })
  // Sans cela, un cache illisible au démarrage arrêtait le processus.
  .catch((err) => console.error('cache de tuiles : préparation interrompue,', err.message));

server.listen(config.port, config.host, () => {
  console.log(`Piùnaise ${config.version} écoute sur http://${config.host}:${config.port} (adresse publique ${config.publicUrl})`);
  console.log(`daily n°${daily.number} du ${daily.date} | connexion ${enabledProviders.length ? enabledProviders.join(', ') : 'au pseudo seulement'} | admins ${config.adminEmails.size}`);
  if (config.devLogin) console.log('ATTENTION : DEV_LOGIN=1, connexion simulée ouverte. À ne jamais activer en ligne.');
});

function shutdown() {
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
