// Logique de jeu : tirage de la daily, score, progression d'un joueur.

import { createHash } from 'node:crypto';
import { config } from './config.js';
import { CATEGORIES, dailySeed, db, now, themeOf, tx } from './db.js';
import { haversineKm, nearestOnRings } from './shape.js';

export { haversineKm };

export const MAX_POINTS = 100;
// Une partie : 7 pins, puis 3 bonus joués sans frontières et comptés double.
// Les parties tirées avant le 27 novembre 2026 en comptent 10 et 3 : le rang
// du premier bonus se déduit donc de la taille de la partie, pas d'ici.
export const MAIN_PINS = 7;
export const BONUS_PINS = 3;
export const BONUS_MULTIPLIER = 2;
const TOTAL_PINS = MAIN_PINS + BONUS_PINS;
// Nombre de bonus d'une partie selon sa taille. Une partie de salon de 5
// lieux n'en garde qu'un, toutes les autres en ont 3.
export const bonusCountOf = (total) => (total <= 5 ? 1 : BONUS_PINS);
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
// Les longueurs sont bornées : la clé est recopiée dans quatre tables.
const PRACTICE_KEY = /^essai-(\d{1,12})-\d{10,16}$/;
const isPractice = (key) => PRACTICE_KEY.test(key);
// Vrai si la clé a la forme d'une partie d'essai de ce joueur. Ne dit pas
// qu'elle existe : voir practiceOf.
export const ownsPractice = (key, userId) => PRACTICE_KEY.exec(key)?.[1] === String(userId);

// Une partie en salon (mode Live) suit le même principe, sous une clé
// "live-<code du salon>-<horodatage>". Ses joueurs la partagent. Voir src/live.js.
const LIVE_KEY = /^live-[A-Z]{4}-\d{10,16}$/;
export const isLive = (key) => LIVE_KEY.test(key);
// Partie jetable : ni classement, ni série, ni lieu consommé.
const isThrowaway = (key) => isPractice(key) || isLive(key);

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

export function speedFactor(seconds, speed = SPEED) {
  if (seconds <= speed.graceSeconds) return 1;
  if (seconds >= speed.floorSeconds) return speed.floor;
  const progress = (seconds - speed.graceSeconds) / (speed.floorSeconds - speed.graceSeconds);
  return 1 - (1 - speed.floor) * progress;
}

// Règle de vitesse d'un salon qui donne limitSeconds par lieu : le score
// baisse jusqu'à 70 % à la fin du temps, comme dans la partie du jour.
export const speedFor = (limitSeconds) => ({ ...SPEED, floorSeconds: limitSeconds, limitSeconds });

export const precisionOf = (scaleKm) => (scaleKm <= 5 ? 'ville' : scaleKm <= 200 ? 'pays' : 'monde');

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
  if (rings) return nearestOnRings(rings, lat, lng).km;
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
export function rngFor(key) {
  const digest = createHash('sha256').update(`${dailySeed()}:${key}`).digest();
  let state = digest.readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled(items, rand) {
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
  SELECT id, last_used_on, difficulty AS tier, category FROM pins WHERE source = 'catalog' AND active = 1 ${LEAST_RECENT}`);

// Dosage d'une partie de 10 lieux : 4 lieux connus, 4 de notoriété moyenne,
// 2 difficiles. Assez pour qu'un joueur moyen place la plupart des lieux,
// sans retirer les colles. Les niveaux sont fixés au chargement du
// catalogue (voir FAME_CUTS dans db.js).
export const TIER_QUOTA = [[1, 4], [2, 4], [3, 2]];
// Dosage par thème : les villes et les pays font 7 lieux sur 10. Les
// monuments et la nature (parcs, montagnes, volcans, lacs) se partagent le
// reste. L'ordre compte : quand il faut moins de 10 lieux, ce sont les
// derniers thèmes de la liste qui sautent.
export const THEME_QUOTA = [['villes', 5], ['pays', 2], ['sites', 2], ['nature', 1]];

// Les count premières cases d'un dosage, mélangées. S'il en faut moins de
// 10 (des pins perso prennent des places), les dernières cases sautent : les
// lieux difficiles pour les niveaux, la nature pour les thèmes.
// spread : les cases se répartissent en proportion du dosage au lieu de
// sauter par la fin. C'est le cas d'une partie de salon, de 5 à 15 lieux.
function quotaSlots(quota, count, rand, { spread = false } = {}) {
  const slots = quota.flatMap(([key, n]) => Array(n).fill(key));
  const picked = spread
    ? Array.from({ length: count }, (_, i) => slots[Math.floor((i * slots.length) / count)])
    : slots.slice(0, count);
  return shuffled(picked, rand);
}

// Tire count lieux du catalogue en respectant les deux dosages. Chaque case
// reçoit un thème et un niveau, tirés indépendamment : un jour les deux
// lieux difficiles sont des villes, un autre un pays et un monument. Dans
// une case, le choix reste un hasard pur. Le mode France passe ses propres
// thèmes dans themeQuota, et themeOfRow range chacun de ses lieux.
export function drawDosed(catalog, rand, taken, count, {
  tierQuota = TIER_QUOTA, themeQuota = THEME_QUOTA, spread = false, themeOfRow = (row) => themeOf(row.category),
} = {}) {
  const groups = new Map();
  const group = (key) => {
    if (!groups.has(key)) groups.set(key, []);
    return groups.get(key);
  };
  for (const row of catalog) {
    const theme = themeOfRow(row);
    group(`${theme}:${row.tier}`).push(row);
    group(theme).push(row);
    group(`:${row.tier}`).push(row);
  }
  const tiers = quotaSlots(tierQuota, count, rand, { spread });
  const themes = quotaSlots(themeQuota, count, rand, { spread });
  const out = [];
  for (const [i, tier] of tiers.entries()) {
    // Case épuisée : le thème passe avant le niveau, puis tout le catalogue.
    const pools = [groups.get(`${themes[i]}:${tier}`), groups.get(themes[i]), groups.get(`:${tier}`), catalog];
    for (const pool of pools) {
      const [id] = drawRandom(pool ?? [], rand, taken, 1);
      if (id == null) continue;
      out.push(id);
      break;
    }
  }
  return out;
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
  // Une partie de salon est tirée une fois pour toutes par ensureLiveGame,
  // à sa taille : elle ne se complète jamais.
  if (isLive(date)) {
    if (known.existing) return known.existing;
    throw new GameError('Cette partie n\'existe pas.', 404);
  }

  const practice = isThrowaway(date);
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

    // Les dailies sont numérotées 1, 2, 3. Les parties d'essai et de salon
    // prennent des numéros négatifs, pour ne pas décaler cette suite.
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
  const pins = rows.map((row) => ({ ...row, bonus: row.idx >= rows.length - bonusCountOf(rows.length) }));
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

// Où la réponse tombe par rapport à la zone du score plein. bullseye : elle
// est dedans. edge : pour un lieu au contour réel manqué, le point du bord
// le plus proche et sa distance. C'est ce bord que la carte relie à la
// réponse : viser le Burkina Faso depuis le Mali se mesure à la frontière,
// pas au centre du pays.
export function landing(pin, guess) {
  if (guess.missed) return { bullseye: false, edge: null };
  const rings = ringsOf(pin);
  if (!rings) return { bullseye: outsideZoneKm(pin, guess.lat, guess.lng) === 0, edge: null };
  const near = nearestOnRings(rings, guess.lat, guess.lng);
  if (near.km === 0) return { bullseye: true, edge: null };
  return { bullseye: false, edge: { lat: Number(near.lat.toFixed(4)), lng: Number(near.lng.toFixed(4)), km: near.km } };
}

// Ce que le joueur voit APRÈS avoir répondu.
const reveal = (pin, guess) => ({
  ...prompt(pin),
  // Temps écoulé sans punaise posée : pas de réponse à montrer sur la carte.
  missed: Boolean(guess.missed),
  guess: guess.missed ? null : { lat: guess.lat, lng: guess.lng },
  target: { lat: pin.lat, lng: pin.lng },
  ...landing(pin, guess),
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
    mainCount: pins.length - bonusCountOf(pins.length),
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
  const practice = await practiceOf(date, userId);
  if (date !== todayStr() && !practice) throw new GameError('La daily a changé. Recharge la page.', 409);
  // Une partie d'essai se termine sans laisser de résultat.
  return recordGuess(userId, date, idx, lat, lng, { keepResult: !practice });
}

// Ce que le joueur voit d'un lieu avant d'y répondre, pour un salon.
export async function promptOf(date, idx) {
  const pins = await pinsFor(date);
  return pins[idx] ? prompt(pins[idx]) : null;
}

// Note et range une réponse, sans regarder à quelle partie elle appartient :
// submitGuess et src/live.js font ce contrôle avant. keepResult : écrit le
// résultat de la partie au dernier lieu, pour le classement.
// speed : règle de vitesse, celle d'un salon quand son temps par lieu change.
export async function recordGuess(userId, date, idx, lat, lng, { keepResult = false, speed: rule = SPEED } = {}) {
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
    // Le chrono part quand le serveur montre le lieu. Une réponse à un lieu
    // jamais montré comptait zéro seconde : le score plein sans avoir joué.
    const shown = await shownStmt.get(userId, date, idx);
    if (!shown) throw new GameError('Ce lieu n\'est pas encore ouvert.', 409);
    const elapsed = Math.max(0, (Date.now() - shown.shown_at) / 1000);
    const seconds = Math.min(rule.limitSeconds, elapsed);
    // Une réponse sans punaise, ou arrivée bien après la fin du temps, vaut
    // zéro. Le navigateur envoie la punaise posée dès que le temps s'arrête :
    // un envoi tardif vient d'un onglet resté ouvert, ou d'une triche.
    if (!placed || elapsed > rule.limitSeconds + LATE_GRACE_SECONDS) {
      await insertGuessStmt.run(userId, date, idx, 0, 0, 0, 0, seconds, 0, 1, now());
    } else {
      // distKm (affiché au joueur) va jusqu'au centre du lieu. Le score, lui,
      // dépend de la distance au bord de la zone.
      const distKm = haversineKm(lat, lng, pin.lat, pin.lng);
      const speed = speedFactor(seconds, rule);
      const points = Math.round(scoreFor(outsideZoneKm(pin, lat, lng), 0, pin.scale_km) * speed) * multiplierOf(pin);
      await insertGuessStmt.run(userId, date, idx, lat, lng, distKm, points, seconds, speed, 0, now());
    }
    if (idx < pins.length - 1) return false;
    if (!keepResult) return true;
    const totals = await totalsStmt.get(userId, date);
    await saveResultStmt.run(userId, date, totals.score, totals.seconds, now());
    return true;
  });
}

// Dosages d'une partie de salon. level : mix (le dosage du jour), connus ou
// difficiles. theme : tous, ou un thème de THEME_QUOTA.
const LIVE_TIERS = { mix: TIER_QUOTA, connus: [[1, 1]], difficiles: [[3, 1]] };

// Tire la partie d'un salon selon ses réglages. Comme une partie d'essai,
// elle pioche dans tout le catalogue et ne consomme aucun lieu. Un thème
// choisi s'applique à tous les lieux, même quand une difficulté s'épuise.
export async function ensureLiveGame(key, { count, level, theme }) {
  if (!isLive(key)) throw new GameError('Clé de salon invalide.');
  return tx(async () => {
    const existing = await getDailyStmt.get(key);
    if (existing) return existing;
    const rand = rngFor(key);
    const rows = (await catalogStmt.all()).map((row) => ({ ...row, last_used_on: null }));
    const catalog = theme === 'tous' ? rows : rows.filter((row) => themeOf(row.category) === theme);
    const picks = drawDosed(catalog, rand, new Set(), count, {
      tierQuota: LIVE_TIERS[level] ?? TIER_QUOTA,
      themeQuota: theme === 'tous' ? THEME_QUOTA : [[theme, 1]],
      spread: true,
    });
    if (picks.length < count) throw new GameError('Pas assez de lieux pour ces réglages. Change le thème ou la difficulté.', 409);
    const daily = { date: key, number: Math.min(0, (await firstNumberStmt.get()).n) - 1 };
    await insertDailyStmt.run(daily.date, daily.number, now());
    for (const [i, id] of picks.entries()) await insertDailyPinStmt.run(key, i, id);
    pinsEpoch += 1;
    pinsCache.delete(key);
    return daily;
  });
}

// Ouvre une nouvelle partie d'essai pour ce joueur et renvoie sa clé.
export async function startPractice(userId) {
  const key = `essai-${userId}-${Date.now()}`;
  await ensureDaily(key);
  return key;
}

const dailyExistsStmt = db.prepare('SELECT 1 AS ok FROM dailies WHERE date = ?');

// Vrai si cette clé est une partie d'essai du joueur que startPractice a
// créée. La forme seule ne suffit pas : lire ou jouer une partie la crée au
// besoin, et n'importe quelle clé bien formée ouvrait donc une partie neuve,
// sans passer par la limite de /api/practice.
export async function practiceOf(key, userId) {
  return ownsPractice(key, userId) && Boolean(await dailyExistsStmt.get(key));
}

const oldPracticeStmt = db.prepare("SELECT date FROM dailies WHERE (date LIKE 'essai-%' OR date LIKE 'live-%') AND created_at < ?");
const dropPracticeStmts = ['guesses', 'progress', 'daily_pins', 'dailies'].map((table) => db.prepare(`DELETE FROM ${table} WHERE date = ?`));

// Les parties d'essai et de salon sont jetables : celles de plus de deux
// jours sont retirées de la base au démarrage, puis toutes les heures.
export async function purgeOldPractice() {
  const cutoff = new Date(Date.now() - 2 * 86400e3).toISOString();
  const old = await oldPracticeStmt.all(cutoff);
  if (old.length === 0) return 0;
  await tx(async () => {
    for (const { date } of old) for (const stmt of dropPracticeStmts) await stmt.run(date);
  });
  return old.length;
}
