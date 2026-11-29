// Logique de jeu : tirage de la daily, score, progression d'un joueur.

import { createHash } from 'node:crypto';
import { config } from './config.js';
import { CATEGORIES, dailySeed, db, now, tx } from './db.js';
import { outsideRingsKm } from './shape.js';

export const MAX_POINTS = 100;
// Une partie : 7 pins, puis 3 bonus joués sans frontières et comptés double.
// Les parties tirées avant le 27 novembre 2026 en comptent 10 et 3 : le rang
// du premier bonus se déduit donc de la taille de la partie, pas d'ici.
export const MAIN_PINS = 7;
export const BONUS_PINS = 3;
export const BONUS_MULTIPLIER = 2;
const TOTAL_PINS = MAIN_PINS + BONUS_PINS;
const MAX_CUSTOM_PER_DAY = 2;
// Un pin perso ne revient pas avant ce délai, sinon un petit stock tourne en boucle.
const CUSTOM_COOLDOWN_DAYS = 20;

export class GameError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// pin.bonus est posé par pinsFor : vrai pour les 3 derniers lieux d'une partie.
const multiplierOf = (pin) => (pin.bonus ? BONUS_MULTIPLIER : 1);

// Une partie d'essai se range dans les mêmes tables qu'une daily, sous une
// clé "essai-<joueur>-<horodatage>" à la place de la date. Elle ne compte
// ni au classement ni dans les séries, qui ne lisent que de vraies dates.
const PRACTICE_KEY = /^essai-(\d+)-\d+$/;
const isPractice = (key) => PRACTICE_KEY.test(key);
export const ownsPractice = (key, userId) => PRACTICE_KEY.exec(key)?.[1] === String(userId);

// ---- Dates ---------------------------------------------------------------

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
});
const clockFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: config.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

// Date du jour dans le fuseau du jeu, au format AAAA-MM-JJ.
export const todayStr = (date = new Date()) => dayFormat.format(date);

export function shiftDate(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function secondsUntilNextDaily(date = new Date()) {
  const [h, m, s] = clockFormat.format(date).split(':').map(Number);
  return 86400 - (h * 3600 + m * 60 + s);
}

// ---- Score ---------------------------------------------------------------

export function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Score plein dans le rayon de tolérance, puis décroissance exponentielle :
// à scaleKm de la zone, il reste 37 % des points.
export function scoreFor(distKm, toleranceKm, scaleKm) {
  if (distKm <= toleranceKm) return MAX_POINTS;
  return Math.round(MAX_POINTS * Math.exp(-(distKm - toleranceKm) / scaleKm));
}

// La vitesse compte dans le score. Seule une réponse donnée dans la première
// seconde garde tous ses points. Ensuite le score baisse en ligne droite, d'un
// point de pourcentage par seconde, jusqu'à 70 % à 30 secondes. À 30 secondes
// le temps est écoulé : la punaise posée part telle quelle, et sans punaise
// le lieu vaut zéro.
export const SPEED = { graceSeconds: 1, floorSeconds: 30, floor: 0.7, limitSeconds: 30 };
// Marge laissée au réseau et à l'horloge du navigateur avant de compter une
// réponse comme arrivée hors délai.
const LATE_GRACE_SECONDS = 3;

export function speedFactor(seconds) {
  if (seconds <= SPEED.graceSeconds) return 1;
  if (seconds >= SPEED.floorSeconds) return SPEED.floor;
  const progress = (seconds - SPEED.graceSeconds) / (SPEED.floorSeconds - SPEED.graceSeconds);
  return 1 - (1 - SPEED.floor) * progress;
}

const precisionOf = (scaleKm) => (scaleKm <= 5 ? 'ville' : scaleKm <= 200 ? 'pays' : 'monde');

// Zone de score plein d'un pin : un cercle pour un lieu ponctuel, un ovale
// orienté pour un lieu étendu. rotDeg est l'angle du grand axe, 0 = est-ouest.
export function zoneOf(pin) {
  const oval = pin.zone_a_km != null && pin.zone_b_km != null && pin.zone_a_km !== pin.zone_b_km;
  const zone = oval
    ? { aKm: pin.zone_a_km, bKm: pin.zone_b_km, rotDeg: pin.zone_rot_deg ?? 0 }
    : { aKm: pin.tolerance_km, bKm: pin.tolerance_km, rotDeg: 0 };
  // Contour réel du lieu, quand OpenStreetMap le fournit : il remplace
  // l'ovale pour la note comme pour le tracé.
  const rings = ringsOf(pin);
  return rings ? { ...zone, rings } : zone;
}

// Anneaux [lng, lat] du contour d'un pin. Le texte JSON de la base n'est lu
// qu'une fois par contour.
const ringCache = new Map();
function ringsOf(pin) {
  if (!pin.zone_poly) return null;
  if (!ringCache.has(pin.zone_poly)) ringCache.set(pin.zone_poly, JSON.parse(pin.zone_poly));
  return ringCache.get(pin.zone_poly);
}

// Mêmes constantes que le tracé côté navigateur : la zone dessinée et la
// zone notée coïncident.
const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;

// Distance en km entre la réponse et le bord de la zone, 0 si elle est dedans.
export function outsideZoneKm(pin, lat, lng) {
  const toCenter = haversineKm(lat, lng, pin.lat, pin.lng);
  const { aKm, bKm, rotDeg, rings } = zoneOf(pin);
  if (rings) return outsideRingsKm(rings, lat, lng);
  if (aKm === bKm) return Math.max(0, toCenter - aKm);

  // Coordonnées de la réponse dans le repère de l'ovale, en km.
  const rad = Math.PI / 180;
  const dLng = ((lng - pin.lng + 540) % 360) - 180;
  const x = dLng * KM_PER_DEG_LNG * Math.cos(pin.lat * rad);
  const y = (lat - pin.lat) * KM_PER_DEG_LAT;
  const cos = Math.cos(rotDeg * rad);
  const sin = Math.sin(rotDeg * rad);
  // r vaut 1 sur le bord de l'ovale, moins de 1 dedans, plus de 1 dehors.
  const r = Math.hypot((x * cos + y * sin) / aKm, (-x * sin + y * cos) / bKm);
  if (r <= 1) return 0;
  // Le bord se trouve à la fraction 1/r du trajet centre-réponse.
  return toCenter * (1 - 1 / r);
}

// ---- Tirage de la daily --------------------------------------------------

// Générateur pseudo-aléatoire déterministe : même clé, même tirage.
function rngFor(key) {
  const digest = createHash('sha256').update(`${dailySeed()}:${key}`).digest();
  let state = digest.readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(items, rand) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const LEAST_RECENT = 'ORDER BY last_used_on IS NOT NULL, last_used_on, id';
const customStmt = db.prepare(`
  SELECT id, last_used_on FROM pins
  WHERE source = 'custom' AND active = 1 AND (last_used_on IS NULL OR last_used_on <= ?) ${LEAST_RECENT}`);
const catalogStmt = db.prepare(`
  SELECT id, last_used_on, difficulty AS tier FROM pins WHERE source = 'catalog' AND active = 1 ${LEAST_RECENT}`);

// Dosage d'une partie de 10 lieux : 4 lieux connus, 4 de notoriété moyenne,
// 2 difficiles. Assez pour qu'un joueur moyen place la plupart des lieux,
// sans retirer les colles. Les niveaux sont fixés au chargement du
// catalogue (voir FAME_CUTS dans db.js).
const TIER_QUOTA = [[1, 4], [2, 4], [3, 2]];

// Niveaux des count lieux à tirer, mélangés. S'il en faut moins de 10 (des
// pins perso prennent des places), ce sont les plus difficiles qui sautent.
function tierSlots(count, rand) {
  const slots = TIER_QUOTA.flatMap(([tier, n]) => Array(n).fill(tier));
  return shuffled(slots.slice(0, count), rand);
}

// Tire count lieux du catalogue en respectant le dosage. Dans chaque niveau
// le choix reste un hasard pur, sans regard pour le type de lieu.
function drawDosed(catalog, rand, taken, count) {
  const byTier = new Map();
  for (const row of catalog) {
    if (!byTier.has(row.tier)) byTier.set(row.tier, []);
    byTier.get(row.tier).push(row);
  }
  const out = [];
  for (const tier of tierSlots(count, rand)) {
    // Niveau épuisé ou absent : on pioche dans tout le catalogue.
    const [id] = drawRandom(byTier.get(tier) ?? [], rand, taken, 1);
    out.push(id ?? drawRandom(catalog, rand, taken, 1)[0]);
  }
  return out.filter((id) => id != null);
}

// Tire count pins au hasard parmi rows, sans tenir compte du type ni de la
// notoriété. rows est trié du moins récemment joué au plus récent : on vide
// d'abord les pins jamais sortis, pour ne répéter un lieu qu'une fois le
// stock épuisé.
function drawRandom(rows, rand, taken, count) {
  const out = [];
  for (let start = 0; start < rows.length && out.length < count;) {
    let end = start;
    while (end < rows.length && rows[end].last_used_on === rows[start].last_used_on) end += 1;
    for (const row of shuffled(rows.slice(start, end), rand)) {
      if (out.length === count) break;
      if (taken.has(row.id)) continue;
      taken.add(row.id);
      out.push(row.id);
    }
    start = end;
  }
  return out;
}

const getDailyStmt = db.prepare('SELECT date, number FROM dailies WHERE date = ?');
const dailyPinIdsStmt = db.prepare('SELECT pin_id FROM daily_pins WHERE date = ? ORDER BY idx');
const lastNumberStmt = db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM dailies');
const firstNumberStmt = db.prepare('SELECT COALESCE(MIN(number), 0) AS n FROM dailies');
const insertDailyStmt = db.prepare('INSERT INTO dailies (date, number, created_at) VALUES (?, ?, ?)');
const insertDailyPinStmt = db.prepare('INSERT INTO daily_pins (date, idx, pin_id) VALUES (?, ?, ?)');
const markUsedStmt = db.prepare('UPDATE pins SET last_used_on = ? WHERE id = ?');

// Crée la daily de la date au premier appel, puis la relit en base.
// Une daily créée avant l'arrivée des bonus est complétée, sans toucher
// aux pins déjà tirés.
export async function ensureDaily(date) {
  const read = async () => {
    const existing = await getDailyStmt.get(date);
    const have = existing ? (await dailyPinIdsStmt.all(date)).map((r) => r.pin_id) : [];
    return { existing, have };
  };
  const known = await read();
  if (known.existing && known.have.length >= TOTAL_PINS) return known.existing;

  const practice = isPractice(date);
  return tx(async () => {
    // Relu dans la transaction : entre la lecture ci-dessus et l'ouverture de
    // celle-ci, une autre requête a pu tirer la même partie.
    const { existing, have } = await read();
    if (existing && have.length >= TOTAL_PINS) return existing;

    const rand = rngFor(`${date}:${have.length}`);
    const taken = new Set(have);
    // Une partie d'essai pioche dans tout le catalogue, sans regarder ce qui
    // est déjà sorti, et ne consomme aucun lieu des vraies dailies.
    const catalogRows = await catalogStmt.all();
    const catalog = practice ? catalogRows.map((row) => ({ ...row, last_used_on: null })) : catalogRows;
    const added = [];

    // Jusqu'à deux pins perso, seulement dans une daily neuve.
    const fresh = have.length === 0 && !practice;
    const customs = fresh ? drawRandom(await customStmt.all(shiftDate(date, -CUSTOM_COOLDOWN_DAYS)), rand, taken, MAX_CUSTOM_PER_DAY) : [];
    // Le catalogue complète jusqu'à 10, déjà mélangé par drawDosed.
    const picks = drawDosed(catalog, rand, taken, TOTAL_PINS - have.length - customs.length);
    if (have.length < MAIN_PINS) {
      // Les pins perso se mêlent au hasard parmi les 7 premiers lieux.
      const mainCount = MAIN_PINS - have.length - customs.length;
      added.push(...shuffled([...customs, ...picks.slice(0, mainCount)], rand), ...picks.slice(mainCount));
    } else {
      added.push(...picks);
    }
    if (have.length + added.length < TOTAL_PINS) throw new GameError('Le catalogue ne contient pas assez de pins.', 500);

    // Les dailies sont numérotées 1, 2, 3. Les parties d'essai prennent des
    // numéros négatifs, pour ne pas décaler cette suite.
    const number = practice ? Math.min(0, (await firstNumberStmt.get()).n) - 1 : (await lastNumberStmt.get()).n + 1;
    const daily = existing ?? { date, number };
    if (!existing) await insertDailyStmt.run(daily.date, daily.number, now());
    for (const [i, id] of added.entries()) {
      await insertDailyPinStmt.run(date, have.length + i, id);
      if (!practice) await markUsedStmt.run(date, id);
    }
    pinsEpoch += 1;
    pinsCache.delete(date);
    return daily;
  });
}

// ---- Progression d'un joueur --------------------------------------------

const pinsOfDayStmt = db.prepare(`
  SELECT dp.idx, p.id, p.title, p.subtitle, p.hint, p.category, p.lat, p.lng, p.tolerance_km, p.scale_km,
         p.zone_a_km, p.zone_b_km, p.zone_rot_deg, p.zone_poly, p.blurb, p.wiki_page
  FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id
  WHERE dp.date = ? ORDER BY dp.idx`);
const guessesStmt = db.prepare(`
  SELECT idx, lat, lng, dist_km, points, seconds, speed, missed FROM guesses WHERE user_id = ? AND date = ? ORDER BY idx`);
const markShownStmt = db.prepare('INSERT INTO progress (user_id, date, idx, shown_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
const shownStmt = db.prepare('SELECT shown_at FROM progress WHERE user_id = ? AND date = ? AND idx = ?');
const insertGuessStmt = db.prepare(`
  INSERT INTO guesses (user_id, date, idx, lat, lng, dist_km, points, seconds, speed, missed, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const totalsStmt = db.prepare('SELECT SUM(points) AS score, SUM(seconds) AS seconds FROM guesses WHERE user_id = ? AND date = ?');
// Remplace le résultat s'il existe : c'est le cas d'un joueur qui avait fini
// les 10 pins avant l'ajout des bonus.
const saveResultStmt = db.prepare(`
  INSERT INTO results (user_id, date, score, seconds, completed_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(user_id, date) DO UPDATE SET
    score = excluded.score, seconds = excluded.seconds, completed_at = excluded.completed_at`);

// Les pins d'une date ne changent que si l'admin en modifie un.
const pinsCache = new Map();
// Avance à chaque invalidation : une lecture commencée avant n'entre pas dans
// le cache, elle a pu voir les pins d'avant la modification.
let pinsEpoch = 0;
export const invalidatePinsCache = () => {
  pinsEpoch += 1;
  pinsCache.clear();
};

async function pinsFor(date) {
  await ensureDaily(date);
  if (pinsCache.has(date)) return pinsCache.get(date);
  const epoch = pinsEpoch;
  const rows = await pinsOfDayStmt.all(date);
  const pins = rows.map((row) => ({ ...row, bonus: row.idx >= rows.length - BONUS_PINS }));
  if (epoch === pinsEpoch) {
    if (pinsCache.size > 8) pinsCache.clear();
    pinsCache.set(date, pins);
  }
  return pins;
}

// Ce que le joueur voit AVANT de répondre : jamais de coordonnées.
const prompt = (pin) => ({
  idx: pin.idx,
  title: pin.title,
  subtitle: pin.subtitle,
  hint: pin.hint,
  category: pin.category,
  categoryLabel: CATEGORIES[pin.category]?.label ?? pin.category,
  precision: precisionOf(pin.scale_km),
  bonus: pin.bonus,
  multiplier: multiplierOf(pin),
});

// Ce que le joueur voit APRÈS avoir répondu.
const reveal = (pin, guess) => ({
  ...prompt(pin),
  // Temps écoulé sans punaise posée : pas de réponse à montrer sur la carte.
  missed: Boolean(guess.missed),
  guess: guess.missed ? null : { lat: guess.lat, lng: guess.lng },
  target: { lat: pin.lat, lng: pin.lng },
  // Zone de score plein, tracée sur la carte à la révélation.
  zone: zoneOf(pin),
  // Court texte sur le lieu, tiré de Wikipédia. Il nomme souvent le pays ou
  // la région : il ne part donc qu'après la réponse.
  info: pin.blurb
    ? { text: pin.blurb, url: `https://fr.wikipedia.org/wiki/${encodeURIComponent(pin.wiki_page.replaceAll(' ', '_'))}` }
    : null,
  distKm: guess.dist_km,
  points: guess.points,
  seconds: guess.seconds,
  // Part du score gardée grâce à la vitesse, en %. null pour une réponse
  // donnée avant que la vitesse ne compte.
  speedPct: guess.speed == null ? null : Math.round(guess.speed * 100),
});

// État de la partie du jour. Avec open = true, le pin suivant est dévoilé
// et son chrono démarre côté serveur. Avec open = false, rien n'est dévoilé
// et aucun chrono ne démarre : running dit seulement si un lieu déjà affiché
// attend sa réponse, et depuis combien de secondes.
export async function getState(userId, date, { open = true } = {}) {
  const daily = await ensureDaily(date);
  const pins = await pinsFor(date);
  const guesses = await guessesStmt.all(userId, date);
  const done = guesses.map((g) => reveal(pins[g.idx], g));
  const finished = guesses.length >= pins.length;
  const elapsedSince = (shownAt) => Math.max(0, (Date.now() - shownAt) / 1000);
  let current = null;
  let running = null;
  if (!finished && open) {
    // Une ligne écrite : le lieu s'affiche pour la première fois. Aucune : le
    // joueur recharge sa page, le chrono court déjà.
    const { changes } = await markShownStmt.run(userId, date, guesses.length, Date.now());
    const shownAt = (await shownStmt.get(userId, date, guesses.length)).shown_at;
    // Temps déjà écoulé sur ce lieu : non nul après un rechargement de page.
    current = { ...prompt(pins[guesses.length]), elapsedSeconds: elapsedSince(shownAt), firstShown: changes > 0 };
  } else if (!finished) {
    const shown = await shownStmt.get(userId, date, guesses.length);
    if (shown) running = { idx: guesses.length, elapsedSeconds: elapsedSince(shown.shown_at) };
  }
  return {
    date,
    speed: SPEED,
    number: daily.number,
    practice: isPractice(date),
    total: pins.length,
    mainCount: pins.length - BONUS_PINS,
    maxScore: pins.reduce((sum, pin) => sum + MAX_POINTS * multiplierOf(pin), 0),
    score: done.reduce((sum, d) => sum + d.points, 0),
    seconds: done.reduce((sum, d) => sum + d.seconds, 0),
    done,
    current,
    running,
    finished,
    nextInSeconds: secondsUntilNextDaily(),
  };
}

// Enregistre une réponse. Un seul essai par pin, dans l'ordre.
// Renvoie true si la partie vient de se terminer.
export async function submitGuess(userId, date, idx, lat, lng) {
  const practice = ownsPractice(date, userId);
  if (date !== todayStr() && !practice) throw new GameError('La daily a changé. Recharge la page.', 409);
  if (!Number.isInteger(idx)) throw new GameError('Pin invalide.');
  // lat et lng absents : le temps s'est écoulé sans punaise posée.
  const placed = lat != null && lng != null;
  if (placed && (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)) {
    throw new GameError('Position invalide.');
  }
  // Lu hors transaction : pinsFor crée la daily au besoin, dans la sienne.
  const pins = await pinsFor(date);
  return tx(async () => {
    const played = (await guessesStmt.all(userId, date)).length;
    if (idx !== played || idx >= pins.length) throw new GameError('Ce pin est déjà joué ou pas encore ouvert.', 409);
    const pin = pins[idx];
    const shownAt = (await shownStmt.get(userId, date, idx))?.shown_at ?? Date.now();
    const elapsed = Math.max(0, (Date.now() - shownAt) / 1000);
    const seconds = Math.min(SPEED.limitSeconds, elapsed);
    // Une réponse sans punaise, ou arrivée bien après la fin du temps, vaut
    // zéro. Le navigateur envoie la punaise posée dès que le temps s'arrête :
    // un envoi tardif vient d'un onglet resté ouvert, ou d'une triche.
    if (!placed || elapsed > SPEED.limitSeconds + LATE_GRACE_SECONDS) {
      await insertGuessStmt.run(userId, date, idx, 0, 0, 0, 0, seconds, 0, 1, now());
    } else {
      // distKm (affiché au joueur) va jusqu'au centre du lieu. Le score, lui,
      // dépend de la distance au bord de la zone.
      const distKm = haversineKm(lat, lng, pin.lat, pin.lng);
      const speed = speedFactor(seconds);
      const points = Math.round(scoreFor(outsideZoneKm(pin, lat, lng), 0, pin.scale_km) * speed) * multiplierOf(pin);
      await insertGuessStmt.run(userId, date, idx, lat, lng, distKm, points, seconds, speed, 0, now());
    }
    if (idx < pins.length - 1) return false;
    // Une partie d'essai se termine sans laisser de résultat.
    if (practice) return true;
    const totals = await totalsStmt.get(userId, date);
    await saveResultStmt.run(userId, date, totals.score, totals.seconds, now());
    return true;
  });
}

// Ouvre une nouvelle partie d'essai pour ce joueur et renvoie sa clé.
export async function startPractice(userId) {
  const key = `essai-${userId}-${Date.now()}`;
  await ensureDaily(key);
  return key;
}

const oldPracticeStmt = db.prepare("SELECT date FROM dailies WHERE date LIKE 'essai-%' AND created_at < ?");
const dropPracticeStmts = ['guesses', 'progress', 'daily_pins', 'dailies'].map((table) => db.prepare(`DELETE FROM ${table} WHERE date = ?`));

// Les parties d'essai sont jetables : celles de plus de deux jours sont
// retirées de la base au démarrage.
export async function purgeOldPractice() {
  const cutoff = new Date(Date.now() - 2 * 86400e3).toISOString();
  const old = await oldPracticeStmt.all(cutoff);
  if (old.length === 0) return 0;
  await tx(async () => {
    for (const { date } of old) for (const stmt of dropPracticeStmts) await stmt.run(date);
  });
  return old.length;
}
