// Comptes : invités avec pseudo, comptes reliés à un fournisseur de
// connexion (Google, Apple...), sessions par cookie.

import { createHash, randomBytes } from 'node:crypto';
import { config } from './config.js';
import { db, now, tx } from './db.js';
// Crée les tables du mode France avant que les requêtes ci-dessous les citent.
import './france.js';
import { decoded } from './request.js';

const SESSION_DAYS = 365;
const SESSION_COOKIE = 'sid';

// Valeur de users.kind pour un compte relié à au moins un fournisseur. Le
// mot date de l'époque où Google était le seul, et la base n'accepte que
// 'google' ou 'guest' : il veut dire "compte", quel que soit le fournisseur.
// Les fournisseurs réels d'un joueur sont dans la table identities.
const ACCOUNT = 'google';

export class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---- Cookies -------------------------------------------------------------

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    // Un cookie mal encodé est ignoré : il faisait échouer toute la requête.
    const value = eq > 0 ? decoded(part.slice(eq + 1).trim()) : null;
    if (value !== null) out[part.slice(0, eq).trim()] = value;
  }
  return out;
}

function cookie(name, value, maxAgeSeconds) {
  const attrs = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (config.secureCookies) attrs.push('Secure');
  return attrs.join('; ');
}

// Ajoute un cookie à la réponse. Une durée de 0 l'efface.
export function setCookie(res, name, value, maxAgeSeconds) {
  const existing = res.getHeader('Set-Cookie');
  const line = cookie(name, value, maxAgeSeconds);
  res.setHeader('Set-Cookie', existing ? [].concat(existing, line) : [line]);
}

// ---- Sessions ------------------------------------------------------------

// Seule l'empreinte du jeton est stockée : une copie de la base ne permet
// pas de reprendre la session de quelqu'un.
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

const insertSessionStmt = db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)');
const deleteSessionStmt = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
const purgeSessionsStmt = db.prepare('DELETE FROM sessions WHERE expires_at < ?');
// Une ligne par fournisseur relié, une seule pour un invité.
const sessionUserStmt = db.prepare(`
  SELECT u.id, u.kind, u.pseudo, u.last_seen_at, i.provider, i.email AS identity_email
  FROM sessions s
  JOIN users u ON u.id = s.user_id
  LEFT JOIN identities i ON i.user_id = u.id
  WHERE s.token_hash = ? AND s.expires_at > ?
  ORDER BY i.created_at`);
const touchUserStmt = db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?');

export async function createSession(res, userId) {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400e3).toISOString();
  await insertSessionStmt.run(hashToken(token), userId, now(), expires);
  setCookie(res, SESSION_COOKIE, token, SESSION_DAYS * 86400);
}

// Efface la session en base, sans toucher au cookie : utile juste avant
// d'en créer une nouvelle pour le même navigateur.
export async function forgetSession(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) await deleteSessionStmt.run(hashToken(token));
}

export async function destroySession(req, res) {
  await forgetSession(req);
  setCookie(res, SESSION_COOKIE, '', 0);
}

// Joueur de la session, avec ses fournisseurs reliés et leurs adresses
// vérifiées. null sans session valide.
export async function currentUser(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const rows = await sessionUserStmt.all(hashToken(token), now());
  if (rows.length === 0) return null;
  const { id, kind, pseudo, last_seen_at: lastSeen } = rows[0];
  const user = {
    id,
    kind,
    pseudo,
    providers: rows.map((row) => row.provider).filter(Boolean),
    emails: rows.map((row) => row.identity_email).filter(Boolean),
  };
  const stamp = now();
  if (lastSeen.slice(0, 13) !== stamp.slice(0, 13)) await touchUserStmt.run(stamp, id);
  return user;
}

export const purgeExpiredSessions = async () => purgeSessionsStmt.run(now());

const pseudoByIdStmt = db.prepare('SELECT pseudo FROM users WHERE id = ?');
export const pseudoOf = async (userId) => (await pseudoByIdStmt.get(userId))?.pseudo ?? null;

// Admin : un compte dont une adresse vérifiée figure dans ADMIN_EMAILS.
export const isAdmin = (user) => Boolean(
  user && user.kind !== 'guest' && (user.emails ?? []).some((email) => config.adminEmails.has(email.toLowerCase())),
);

export const publicUser = (user) => (user
  ? { id: user.id, pseudo: user.pseudo, kind: user.kind === 'guest' ? 'guest' : 'member', providers: user.providers ?? [], isAdmin: isAdmin(user) }
  : null);

// ---- Pseudos -------------------------------------------------------------

// Renvoie le pseudo nettoyé et sa clé d'unicité (insensible à la casse).
export function normalizePseudo(raw) {
  const pseudo = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (pseudo.length < 2 || pseudo.length > 20) throw new AuthError('Le pseudo doit faire entre 2 et 20 caractères.');
  if (!/^[\p{L}\p{N} ._'-]+$/u.test(pseudo)) throw new AuthError('Le pseudo accepte les lettres, chiffres, espaces et . _ \' -');
  return { pseudo, key: pseudo.toLocaleLowerCase('fr') };
}

const pseudoOwnerStmt = db.prepare('SELECT id FROM users WHERE pseudo_key = ?');
const insertUserStmt = db.prepare(`
  INSERT INTO users (kind, google_sub, email, pseudo, pseudo_key, created_at, last_seen_at)
  VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`);
const renameStmt = db.prepare('UPDATE users SET pseudo = ?, pseudo_key = ? WHERE id = ?');

// Dit si un pseudo peut être pris, pour prévenir le joueur pendant la saisie.
// userId : le joueur qui demande, dont le pseudo actuel reste libre pour lui.
export async function pseudoAvailability(rawPseudo, userId = null) {
  let key;
  try {
    ({ key } = normalizePseudo(rawPseudo));
  } catch (err) {
    return { available: false, message: err.message };
  }
  const owner = await pseudoOwnerStmt.get(key);
  if (owner && owner.id !== userId) return { available: false, message: 'Ce pseudo est déjà pris.' };
  return { available: true, message: owner ? 'C\'est ton pseudo actuel.' : 'Ce pseudo est libre.' };
}

export async function createGuest(rawPseudo) {
  const { pseudo, key } = normalizePseudo(rawPseudo);
  // Vérifier puis écrire dans une même transaction : deux inscriptions du
  // même pseudo à la même seconde donnent un refus clair, pas une erreur 500.
  return tx(async () => {
    if (await pseudoOwnerStmt.get(key)) throw new AuthError('Ce pseudo est déjà pris.', 409);
    const stamp = now();
    const { id } = await insertUserStmt.get('guest', null, null, pseudo, key, stamp, stamp);
    return { id, pseudo, kind: 'guest', providers: [], isAdmin: false };
  });
}

export async function renameUser(userId, rawPseudo) {
  const { pseudo, key } = normalizePseudo(rawPseudo);
  return tx(async () => {
    const owner = await pseudoOwnerStmt.get(key);
    if (owner && owner.id !== userId) throw new AuthError('Ce pseudo est déjà pris.', 409);
    await renameStmt.run(pseudo, key, userId);
    return pseudo;
  });
}

// Pseudo libre dérivé d'un nom : "Camille", puis "Camille 2", "Camille 3"...
async function freePseudo(name) {
  const base = String(name || 'Joueur').normalize('NFKC').replace(/[^\p{L}\p{N} ._'-]/gu, '').trim().slice(0, 16) || 'Joueur';
  const root = base.length < 2 ? 'Joueur' : base;
  for (let n = 1; ; n++) {
    const pseudo = n === 1 ? root : `${root} ${n}`;
    const key = pseudo.toLocaleLowerCase('fr');
    if (!(await pseudoOwnerStmt.get(key))) return { pseudo, key };
  }
}

// ---- Connexion par un fournisseur ----------------------------------------

const identityStmt = db.prepare('SELECT user_id FROM identities WHERE provider = ? AND subject = ?');
const identityOfUserStmt = db.prepare('SELECT subject FROM identities WHERE user_id = ? AND provider = ?');
// Les adresses de cette table sont toutes vérifiées par leur fournisseur.
const ownerByEmailStmt = db.prepare('SELECT user_id FROM identities WHERE email = ? ORDER BY created_at LIMIT 1');
const insertIdentityStmt = db.prepare('INSERT INTO identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)');
const identityEmailStmt = db.prepare('UPDATE identities SET email = ? WHERE provider = ? AND subject = ?');
const promoteGuestStmt = db.prepare(`UPDATE users SET kind = '${ACCOUNT}' WHERE id = ? AND kind = 'guest'`);
// Colonnes de la première version, gardées à jour pour qu'un retour à une
// ancienne version du jeu retrouve ses comptes Google.
const legacyGoogleStmt = db.prepare('UPDATE users SET google_sub = ?, email = ? WHERE id = ?');
const deleteUserStmt = db.prepare('DELETE FROM users WHERE id = ?');
const guestDatesStmt = db.prepare(`
  SELECT DISTINCT date FROM guesses WHERE user_id = ? AND LENGTH(date) = 10
  AND date NOT IN (SELECT date FROM guesses WHERE user_id = ?)`);
const moveStmts = ['guesses', 'results', 'progress'].map((table) => db.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id = ? AND date = ?`));
const clearProgressStmt = db.prepare('DELETE FROM progress WHERE user_id = ? AND date = ?');
// Parties du mode France : celles des jours où l'autre fiche n'a rien ouvert
// suivent. france_progress passe en dernier, la condition le relit.
const moveFranceStmts = ['france_results', 'france_guesses', 'france_progress'].map((table) => db.prepare(`
  UPDATE ${table} SET user_id = ? WHERE user_id = ? AND date NOT IN (SELECT date FROM france_progress WHERE user_id = ?)`));
async function moveFrance(fromId, intoId) {
  for (const stmt of moveFranceStmts) await stmt.run(intoId, fromId, intoId);
}

// Verse les parties d'un invité dans un compte, puis supprime l'invité.
// Seules les dates que le compte n'a pas jouées sont reprises.
async function absorbGuest(guestId, ownerId) {
  for (const { date } of await guestDatesStmt.all(guestId, ownerId)) {
    await clearProgressStmt.run(ownerId, date);
    for (const stmt of moveStmts) await stmt.run(ownerId, guestId, date);
  }
  await moveFrance(guestId, ownerId);
  await deleteUserStmt.run(guestId);
}

async function attachIdentity(profile, userId) {
  await insertIdentityStmt.run(profile.provider, profile.sub, userId, profile.email, now());
  if (profile.provider === 'google') await legacyGoogleStmt.run(profile.sub, profile.email, userId);
}

// Relie l'identité donnée par un fournisseur à un joueur et renvoie son id.
// profile : { provider, sub, email, name }, où email est déjà vérifiée ou null.
// sessionUser : le joueur déjà connecté sur ce navigateur, s'il y en a un.
//
// - Identité connue : c'est son joueur. Un invité en cours lui cède ses parties.
// - Identité nouvelle, joueur déjà connecté à un compte : elle s'ajoute au compte.
// - Identité nouvelle, même adresse vérifiée qu'un compte : elle le rejoint.
// - Identité nouvelle, invité en cours : sa fiche devient un compte.
// - Sinon : un compte neuf, au prénom donné par le fournisseur.
export async function loginWithProvider(profile, sessionUser) {
  return tx(async () => {
    const guest = sessionUser?.kind === 'guest' ? sessionUser : null;
    const member = sessionUser && !guest ? sessionUser : null;

    const known = await identityStmt.get(profile.provider, profile.sub);
    if (known) {
      if (member && member.id !== known.user_id) throw new AuthError('Cette connexion est déjà reliée à un autre joueur.', 409);
      if (profile.email) {
        await identityEmailStmt.run(profile.email, profile.provider, profile.sub);
        if (profile.provider === 'google') await legacyGoogleStmt.run(profile.sub, profile.email, known.user_id);
      }
      if (guest) await absorbGuest(guest.id, known.user_id);
      return known.user_id;
    }

    const sameEmail = !member && profile.email ? await ownerByEmailStmt.get(profile.email) : null;
    const ownerId = member?.id ?? sameEmail?.user_id ?? null;
    if (ownerId) {
      if (await identityOfUserStmt.get(ownerId, profile.provider)) {
        throw new AuthError('Ce compte est déjà relié à une autre connexion du même fournisseur.', 409);
      }
      await attachIdentity(profile, ownerId);
      if (guest) await absorbGuest(guest.id, ownerId);
      return ownerId;
    }

    if (guest) {
      await promoteGuestStmt.run(guest.id);
      await attachIdentity(profile, guest.id);
      return guest.id;
    }

    const { pseudo, key } = await freePseudo(profile.name);
    const stamp = now();
    const { id } = await insertUserStmt.get(ACCOUNT, null, null, pseudo, key, stamp, stamp);
    await attachIdentity(profile, id);
    return id;
  });
}

// ---- Fusion de deux fiches, par l'admin ----------------------------------

// Un joueur qui se connecte depuis un autre navigateur que celui où il a joué
// se retrouve avec deux fiches : son invité, et un compte neuf. Seul l'admin
// peut les réunir, car un invité n'a aucune preuve d'identité hors de son
// cookie : un bouton "c'est moi" laissé au joueur permettrait de s'attribuer
// le score d'un autre.

const playerStmt = db.prepare('SELECT id, kind, pseudo FROM users WHERE id = ?');
const playersStmt = db.prepare(`
  SELECT u.id, u.pseudo, u.kind, u.created_at, u.last_seen_at,
    (SELECT COUNT(*) FROM results r WHERE r.user_id = u.id) AS finished,
    (SELECT MAX(r.score) FROM results r WHERE r.user_id = u.id) AS best
  FROM users u ORDER BY u.id`);
const allIdentitiesStmt = db.prepare('SELECT user_id, provider FROM identities ORDER BY created_at');
const identitiesOfStmt = db.prepare('SELECT provider, subject, email FROM identities WHERE user_id = ?');
const playedDatesStmt = db.prepare('SELECT DISTINCT date FROM guesses WHERE user_id = ? AND LENGTH(date) = 10 ORDER BY date');
const moveIdentitiesStmt = db.prepare('UPDATE identities SET user_id = ? WHERE user_id = ?');
const moveSessionsStmt = db.prepare('UPDATE sessions SET user_id = ? WHERE user_id = ?');
const movePinsStmt = db.prepare('UPDATE pins SET created_by = ? WHERE created_by = ?');
const moveEventsStmt = db.prepare('UPDATE events SET user_id = ? WHERE user_id = ?');
const clearLegacyGoogleStmt = db.prepare('UPDATE users SET google_sub = NULL WHERE id = ?');
const becomeAccountStmt = db.prepare(`UPDATE users SET kind = '${ACCOUNT}' WHERE id = ?`);

// Tous les joueurs, pour la page admin.
export async function listPlayers() {
  const providers = new Map();
  for (const { user_id: id, provider } of await allIdentitiesStmt.all()) providers.set(id, [...(providers.get(id) ?? []), provider]);
  return (await playersStmt.all()).map((row) => ({
    id: row.id,
    pseudo: row.pseudo,
    kind: row.kind === 'guest' ? 'guest' : 'member',
    providers: providers.get(row.id) ?? [],
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    finished: Number(row.finished),
    best: row.best == null ? null : Number(row.best),
  }));
}

// Ce qu'une fusion ferait, sans rien écrire. La fiche fromId disparaît, la
// fiche intoId garde son pseudo.
// - kept : parties reprises, celles des jours que intoId n'a pas joués.
// - lost : parties perdues, les deux fiches ayant joué le même jour.
// - conflict : fournisseur que les deux fiches ont chacune relié. La fusion
//   est alors refusée : un compte ne porte qu'une connexion par fournisseur.
export async function mergePreview(fromId, intoId) {
  const from = await playerStmt.get(fromId);
  const into = await playerStmt.get(intoId);
  if (!from || !into) throw new AuthError('Joueur introuvable.', 404);
  if (from.id === into.id) throw new AuthError('Choisis deux fiches différentes.');
  const mine = (await playedDatesStmt.all(fromId)).map((row) => row.date);
  const theirs = new Set((await playedDatesStmt.all(intoId)).map((row) => row.date));
  const fromProviders = (await identitiesOfStmt.all(fromId)).map((row) => row.provider);
  const intoProviders = new Set((await identitiesOfStmt.all(intoId)).map((row) => row.provider));
  return {
    from: { id: from.id, pseudo: from.pseudo },
    into: { id: into.id, pseudo: into.pseudo },
    kept: mine.filter((date) => !theirs.has(date)),
    lost: mine.filter((date) => theirs.has(date)),
    providers: fromProviders.filter((provider) => !intoProviders.has(provider)),
    conflict: fromProviders.find((provider) => intoProviders.has(provider)) ?? null,
  };
}

// Réunit deux fiches : fromId est versée dans intoId, puis supprimée.
// Connexions, sessions, pins perso et parties des jours libres suivent.
export async function mergePlayers(fromId, intoId) {
  return tx(async () => {
    const plan = await mergePreview(fromId, intoId);
    if (plan.conflict) throw new AuthError(`Les deux fiches ont chacune une connexion ${plan.conflict}. Fusion impossible.`, 409);

    for (const date of plan.kept) {
      await clearProgressStmt.run(intoId, date);
      for (const stmt of moveStmts) await stmt.run(intoId, fromId, date);
    }
    const google = (await identitiesOfStmt.all(fromId)).find((identity) => identity.provider === 'google');
    if (google) {
      // google_sub est unique : il quitte la fiche qui disparaît avant d'arriver sur l'autre.
      await clearLegacyGoogleStmt.run(fromId);
      await legacyGoogleStmt.run(google.subject, google.email, intoId);
    }
    await moveIdentitiesStmt.run(intoId, fromId);
    if (plan.providers.length > 0) await becomeAccountStmt.run(intoId);
    await moveSessionsStmt.run(intoId, fromId);
    await movePinsStmt.run(intoId, fromId);
    await moveEventsStmt.run(intoId, fromId);
    await moveFrance(fromId, intoId);
    await deleteUserStmt.run(fromId);
    return plan;
  });
}

// Identité simulée pour tester en local, active seulement avec DEV_LOGIN=1.
export function devProfile(email) {
  if (!config.devLogin) throw new AuthError('Introuvable.', 404);
  const clean = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw new AuthError('Adresse invalide.');
  return { provider: 'google', sub: `dev:${clean}`, email: clean, name: clean.split('@')[0] };
}
