// Mode France : une partie par jour, à part de la partie Classique. Les mêmes
// règles, 7 lieux puis 3 bonus sans frontières, le même chrono, mais
// seulement des lieux de France métropolitaine, sur une carte cadrée sur la
// France. Villes, régions, départements, monuments et lieux de nature.
//
// Le mode France a ses propres lieux et ses propres tables : il ne touche ni
// au tirage ni au score de la partie Classique, ni à son classement.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.js';
import { CATEGORIES, db, getMeta, now, setMeta, themeOf, tx } from './db.js';
import {
  BONUS_MULTIPLIER, BONUS_PINS, bonusCountOf, drawDosed, isLive, TIER_QUOTA, GameError, haversineKm, landing, MAIN_PINS, MAX_POINTS, outsideZoneKm,
  precisionOf, rngFor, scoreFor, secondsUntilNextDaily, SPEED, speedFactor, todayStr, zoneOf,
} from './game.js';

// ---- Règles --------------------------------------------------------------

const TOTAL_PINS = MAIN_PINS + BONUS_PINS;
// Marge laissée au réseau, comme pour la partie Classique.
const LATE_GRACE_SECONDS = 3;

// Cadre de la carte : la France métropolitaine et la Corse, [[ouest, sud],
// [est, nord]]. La carte s'y pose et ne peut pas en sortir.
export const FRANCE_FRAME = [[-5.6, 41.0], [10.0, 51.4]];

// La France fait 1 000 km de large : l'échelle de la partie Classique, 37
// points à 1 000 km, donnerait des points à qui clique n'importe où. Ici il
// reste 37 points sur 100 à 100 km du bord de la zone, et 69 à 37 km.
// Une région ou un département se note sur son contour, et les points
// baissent deux fois plus vite hors de ses limites, comme pour un pays.
export const SCALE_KM = 100;
const TERRITORY_SCALE_KM = 50;
// Rayon du score plein d'un lieu ponctuel : 3 km pour un monument ou un
// sommet. Une ville se joue sur le contour de sa commune, et ne garde un
// cercle de 5 km que si le catalogue n'a pas trouvé sa commune. Un lieu
// étendu garde son ovale ou son contour.
const CITY_TOLERANCE_KM = 5;
const POINT_TOLERANCE_KM = 3;

// Types propres au mode France, à côté de ceux du catalogue mondial.
const LABELS = { region: 'Région', departement: 'Département' };
const TERRITORIES = new Set(['region', 'departement']);
export const labelOf = (category) => LABELS[category] ?? CATEGORIES[category]?.label ?? category;

// Dosage d'une partie : 5 villes, 2 régions ou départements, 2 monuments ou
// sites, 1 lieu de nature. Les niveaux suivent la partie Classique : 4 lieux
// connus, 4 moyens, 2 difficiles.
export const FRANCE_THEMES = [['villes', 5], ['territoires', 2], ['sites', 2], ['nature', 1]];
const themeOfPlace = (row) => (TERRITORIES.has(row.category) ? 'territoires' : themeOf(row.category));

// ---- Tables --------------------------------------------------------------

await db.exec(`
  CREATE TABLE IF NOT EXISTS france_places (
    id INTEGER PRIMARY KEY,
    ext_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    tier INTEGER NOT NULL,
    tolerance_km REAL NOT NULL,
    scale_km REAL NOT NULL,
    zone_a_km REAL,
    zone_b_km REAL,
    zone_rot_deg REAL,
    zone_poly TEXT,
    blurb TEXT,
    wiki_page TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    last_used_on TEXT
  );
  CREATE TABLE IF NOT EXISTS france_days (
    date TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS france_day_places (
    date TEXT NOT NULL REFERENCES france_days(date),
    idx INTEGER NOT NULL,
    place_id INTEGER NOT NULL REFERENCES france_places(id),
    PRIMARY KEY (date, idx)
  );
  CREATE TABLE IF NOT EXISTS france_progress (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    idx INTEGER NOT NULL,
    shown_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, date, idx)
  );
  CREATE TABLE IF NOT EXISTS france_guesses (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    idx INTEGER NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    dist_km REAL NOT NULL,
    points INTEGER NOT NULL,
    seconds REAL NOT NULL,
    speed REAL,
    missed INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, date, idx)
  );
  CREATE TABLE IF NOT EXISTS france_results (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    score INTEGER NOT NULL,
    seconds REAL NOT NULL,
    completed_at TEXT NOT NULL,
    PRIMARY KEY (user_id, date)
  );
  CREATE INDEX IF NOT EXISTS france_results_by_date ON france_results (date, score DESC);
`);

// Tables à suivre quand deux fiches de joueur se réunissent (src/auth.js).
export const FRANCE_PLAYER_TABLES = ['france_guesses', 'france_progress', 'france_results'];

if (db.engine === 'postgres') {
  // Même fermeture que les autres tables : seul ce serveur lit et écrit.
  for (const table of ['france_places', 'france_days', 'france_day_places', ...FRANCE_PLAYER_TABLES]) {
    await db.exec(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
  }
}

// ---- Catalogue -----------------------------------------------------------

// À incrémenter quand les règles de zone ou d'échelle ci-dessus changent :
// les lieux sont alors rechargés au démarrage.
const FRANCE_RULES = 1;

// Ligne de la table pour un lieu de catalog/france.json.
export function placeRow(place) {
  const territory = TERRITORIES.has(place.category);
  const city = place.category === 'ville';
  const zone = place.zone ?? null;
  return {
    ext_id: place.ext_id,
    title: place.title,
    category: place.category,
    lat: place.lat,
    lng: place.lng,
    tier: place.tier,
    // Un lieu étendu garde le petit demi-axe de son ovale, un lieu ponctuel
    // le rayon serré du mode France.
    tolerance_km: zone ? zone.b : city ? CITY_TOLERANCE_KM : POINT_TOLERANCE_KM,
    scale_km: territory ? TERRITORY_SCALE_KM : SCALE_KM,
    zone_a_km: zone?.a ?? null,
    zone_b_km: zone?.b ?? null,
    zone_rot_deg: zone?.rot ?? null,
    zone_poly: place.shape ? JSON.stringify(place.shape) : null,
    blurb: place.text ?? null,
    wiki_page: place.page ?? null,
  };
}

const COLUMNS = ['ext_id', 'title', 'category', 'lat', 'lng', 'tier', 'tolerance_km', 'scale_km', 'zone_a_km', 'zone_b_km', 'zone_rot_deg', 'zone_poly', 'blurb', 'wiki_page'];
const upsertRows = (count) => db.prepare(`
  INSERT INTO france_places (${COLUMNS.join(', ')}, active)
  VALUES ${Array(count).fill(`(${COLUMNS.map(() => '?').join(', ')}, 1)`).join(', ')}
  ON CONFLICT(ext_id) DO UPDATE SET
    ${COLUMNS.slice(1).map((column) => `${column} = excluded.${column}`).join(', ')},
    active = 1`);

// Charge catalog/france.json dans la table france_places. Rejoué seulement
// quand le fichier ou les règles changent. Un lieu retiré du fichier reste
// en base, inactif, pour les parties où il a déjà servi.
export async function seedFrance(file = join(ROOT, 'catalog', 'france.json')) {
  if (!existsSync(file)) return 0;
  const catalog = JSON.parse(readFileSync(file, 'utf8'));
  const version = `${catalog.built_at}:${catalog.places.length}:r${FRANCE_RULES}`;
  if ((await getMeta('france_version')) === version) return 0;
  const rows = catalog.places.map(placeRow).map((row) => COLUMNS.map((column) => row[column]));
  const BATCH = 100;
  const full = upsertRows(BATCH);
  await tx(async () => {
    await db.prepare('UPDATE france_places SET active = 0').run();
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      await (chunk.length === BATCH ? full : upsertRows(chunk.length)).run(...chunk.flat());
    }
    await setMeta('france_version', version);
  });
  return rows.length;
}

// ---- Tirage de la partie du jour -----------------------------------------

const candidatesStmt = db.prepare(`
  SELECT id, last_used_on, tier, category FROM france_places WHERE active = 1
  ORDER BY last_used_on IS NOT NULL, last_used_on, id`);
const getDayStmt = db.prepare('SELECT date, number FROM france_days WHERE date = ?');
const lastNumberStmt = db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM france_days');
const insertDayStmt = db.prepare('INSERT INTO france_days (date, number, created_at) VALUES (?, ?, ?)');
const insertDayPlaceStmt = db.prepare('INSERT INTO france_day_places (date, idx, place_id) VALUES (?, ?, ?)');
const markUsedStmt = db.prepare('UPDATE france_places SET last_used_on = ? WHERE id = ?');

// Crée la partie France de la date au premier appel, puis la relit. Même
// dosage que la partie Classique, et un lieu ne revient qu'une fois sa case
// épuisée.
export async function ensureFranceDay(date) {
  const known = await getDayStmt.get(date);
  if (known) return known;
  // Une partie de salon est tirée une fois par ensureFranceLive.
  if (isLive(date)) throw new GameError('Cette partie n\'existe pas.', 404);
  return tx(async () => {
    const existing = await getDayStmt.get(date);
    if (existing) return existing;
    const picks = drawDosed(await candidatesStmt.all(), rngFor(`france:${date}`), new Set(), TOTAL_PINS, {
      themeQuota: FRANCE_THEMES,
      themeOfRow: themeOfPlace,
    });
    if (picks.length < TOTAL_PINS) throw new GameError('Le catalogue France ne contient pas assez de lieux.', 500);
    const day = { date, number: (await lastNumberStmt.get()).n + 1 };
    await insertDayStmt.run(day.date, day.number, now());
    for (const [idx, id] of picks.entries()) {
      await insertDayPlaceStmt.run(date, idx, id);
      await markUsedStmt.run(date, id);
    }
    placesCache.delete(date);
    return day;
  });
}

// ---- Partie d'un joueur --------------------------------------------------

const placesOfDayStmt = db.prepare(`
  SELECT d.idx, p.id, p.title, p.category, p.lat, p.lng, p.tolerance_km, p.scale_km,
         p.zone_a_km, p.zone_b_km, p.zone_rot_deg, p.zone_poly, p.blurb, p.wiki_page
  FROM france_day_places d JOIN france_places p ON p.id = d.place_id
  WHERE d.date = ? ORDER BY d.idx`);
const placesCache = new Map();

async function placesFor(date) {
  await ensureFranceDay(date);
  if (!placesCache.has(date)) {
    const rows = await placesOfDayStmt.all(date);
    if (placesCache.size > 4) placesCache.clear();
    placesCache.set(date, rows.map((row) => ({ ...row, bonus: row.idx >= rows.length - bonusCountOf(rows.length) })));
  }
  return placesCache.get(date);
}

const guessesStmt = db.prepare(`
  SELECT idx, lat, lng, dist_km, points, seconds, speed, missed FROM france_guesses WHERE user_id = ? AND date = ? ORDER BY idx`);
const markShownStmt = db.prepare('INSERT INTO france_progress (user_id, date, idx, shown_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
const shownStmt = db.prepare('SELECT shown_at FROM france_progress WHERE user_id = ? AND date = ? AND idx = ?');
const insertGuessStmt = db.prepare(`
  INSERT INTO france_guesses (user_id, date, idx, lat, lng, dist_km, points, seconds, speed, missed, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const totalsStmt = db.prepare('SELECT SUM(points) AS score, SUM(seconds) AS seconds FROM france_guesses WHERE user_id = ? AND date = ?');
const saveResultStmt = db.prepare('INSERT INTO france_results (user_id, date, score, seconds, completed_at) VALUES (?, ?, ?, ?, ?)');

const multiplierOf = (place) => (place.bonus ? BONUS_MULTIPLIER : 1);

// Ce que le joueur voit avant de répondre : le nom et le type, sans région.
// À l'échelle de la France, la région donnerait presque la réponse.
const prompt = (place) => ({
  idx: place.idx,
  title: place.title,
  subtitle: null,
  hint: null,
  category: place.category,
  categoryLabel: labelOf(place.category),
  precision: precisionOf(place.scale_km),
  bonus: place.bonus,
  multiplier: multiplierOf(place),
});

const reveal = (place, guess) => ({
  ...prompt(place),
  missed: Boolean(guess.missed),
  guess: guess.missed ? null : { lat: guess.lat, lng: guess.lng },
  target: { lat: place.lat, lng: place.lng },
  ...landing(place, guess),
  zone: zoneOf(place),
  info: place.blurb
    ? { text: place.blurb, url: `https://fr.wikipedia.org/wiki/${encodeURIComponent(place.wiki_page.replaceAll(' ', '_'))}` }
    : null,
  distKm: guess.dist_km,
  points: guess.points,
  seconds: guess.seconds,
  speedPct: guess.speed == null ? null : Math.round(guess.speed * 100),
});

// État de la partie France du jour, sur le modèle de la partie Classique.
// Avec open = true, le lieu suivant est dévoilé et son chrono démarre.
export async function getFranceState(userId, date, { open = true } = {}) {
  const day = await ensureFranceDay(date);
  const places = await placesFor(date);
  const guesses = await guessesStmt.all(userId, date);
  const done = guesses.map((g) => reveal(places[g.idx], g));
  const finished = guesses.length >= places.length;
  const elapsedSince = (shownAt) => Math.max(0, (Date.now() - shownAt) / 1000);
  let current = null;
  let running = null;
  if (!finished && open) {
    const { changes } = await markShownStmt.run(userId, date, guesses.length, Date.now());
    const shownAt = (await shownStmt.get(userId, date, guesses.length)).shown_at;
    current = { ...prompt(places[guesses.length]), elapsedSeconds: elapsedSince(shownAt), firstShown: changes > 0 };
  } else if (!finished) {
    const shown = await shownStmt.get(userId, date, guesses.length);
    if (shown) running = { idx: guesses.length, elapsedSeconds: elapsedSince(shown.shown_at) };
  }
  return {
    mode: 'france',
    date,
    speed: SPEED,
    number: day.number,
    practice: false,
    frame: FRANCE_FRAME,
    total: places.length,
    mainCount: places.length - bonusCountOf(places.length),
    maxScore: places.reduce((sum, place) => sum + MAX_POINTS * multiplierOf(place), 0),
    score: done.reduce((sum, d) => sum + d.points, 0),
    seconds: done.reduce((sum, d) => sum + d.seconds, 0),
    done,
    current,
    running,
    finished,
    nextInSeconds: secondsUntilNextDaily(),
  };
}

// Enregistre une réponse, avec les règles de la partie Classique : un seul
// essai par lieu, dans l'ordre, et le chrono compté par le serveur.
// Renvoie true si la partie vient de se terminer.
export async function submitFrance(userId, date, idx, lat, lng, { today = todayStr() } = {}) {
  if (date !== today) throw new GameError('La partie France a changé. Recharge la page.', 409);
  return recordFrance(userId, date, idx, lat, lng, { keepResult: true });
}

// Note et range une réponse sans regarder à quelle partie elle appartient :
// submitFrance et src/live.js font ce contrôle avant. speed : la règle de
// vitesse d'un salon dont le temps par lieu change.
export async function recordFrance(userId, date, idx, lat, lng, { keepResult = false, speed: rule = SPEED } = {}) {
  if (!Number.isInteger(idx)) throw new GameError('Lieu invalide.');
  const placed = lat != null && lng != null;
  if (placed && (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)) {
    throw new GameError('Position invalide.');
  }
  const places = await placesFor(date);
  return tx(async () => {
    const played = (await guessesStmt.all(userId, date)).length;
    if (idx !== played || idx >= places.length) throw new GameError('Ce lieu est déjà joué ou pas encore ouvert.', 409);
    const place = places[idx];
    const shown = await shownStmt.get(userId, date, idx);
    if (!shown) throw new GameError('Ce lieu n\'est pas encore ouvert.', 409);
    const elapsed = Math.max(0, (Date.now() - shown.shown_at) / 1000);
    const seconds = Math.min(rule.limitSeconds, elapsed);
    if (!placed || elapsed > rule.limitSeconds + LATE_GRACE_SECONDS) {
      await insertGuessStmt.run(userId, date, idx, 0, 0, 0, 0, seconds, 0, 1, now());
    } else {
      const distKm = haversineKm(lat, lng, place.lat, place.lng);
      const speed = speedFactor(seconds, rule);
      const points = Math.round(scoreFor(outsideZoneKm(place, lat, lng), 0, place.scale_km) * speed) * multiplierOf(place);
      await insertGuessStmt.run(userId, date, idx, lat, lng, distKm, points, seconds, speed, 0, now());
    }
    if (idx < places.length - 1) return false;
    if (!keepResult) return true;
    const totals = await totalsStmt.get(userId, date);
    await saveResultStmt.run(userId, date, totals.score, totals.seconds, now());
    return true;
  });
}

// ---- Salon du mode Live --------------------------------------------------

// Un salon du mode Live peut jouer la France : sa partie vit dans les tables
// France, sous la clé du salon, et ne laisse aucun résultat. Les thèmes du
// salon sont ceux de la partie Monde : "pays" y devient les régions et les
// départements.
const LIVE_TIERS = { mix: TIER_QUOTA, connus: [[1, 1]], difficiles: [[3, 1]] };
const LIVE_THEMES = { villes: 'villes', pays: 'territoires', sites: 'sites', nature: 'nature' };
const firstNumberStmt = db.prepare('SELECT COALESCE(MIN(number), 0) AS n FROM france_days');

export async function ensureFranceLive(key, { count, level, theme }) {
  if (!isLive(key)) throw new GameError('Clé de salon invalide.');
  return tx(async () => {
    const existing = await getDayStmt.get(key);
    if (existing) return existing;
    const wanted = LIVE_THEMES[theme];
    const rows = (await candidatesStmt.all()).map((row) => ({ ...row, last_used_on: null }));
    const pool = wanted ? rows.filter((row) => themeOfPlace(row) === wanted) : rows;
    const picks = drawDosed(pool, rngFor(`france:${key}`), new Set(), count, {
      tierQuota: LIVE_TIERS[level] ?? TIER_QUOTA,
      themeQuota: wanted ? [[wanted, 1]] : FRANCE_THEMES,
      themeOfRow: themeOfPlace,
      spread: true,
    });
    if (picks.length < count) throw new GameError('Pas assez de lieux pour ces réglages. Change le thème ou la difficulté.', 409);
    // Numéros négatifs, comme les parties d'essai : la suite des parties
    // France du jour ne bouge pas.
    const day = { date: key, number: Math.min(0, (await firstNumberStmt.get()).n) - 1 };
    await insertDayStmt.run(day.date, day.number, now());
    for (const [idx, id] of picks.entries()) await insertDayPlaceStmt.run(key, idx, id);
    placesCache.delete(key);
    return day;
  });
}

// Ce que le joueur voit d'un lieu avant d'y répondre, pour un salon.
export async function franceLivePrompt(key, idx) {
  const places = await placesFor(key);
  return places[idx] ? prompt(places[idx]) : null;
}

const answersStmt = db.prepare('SELECT user_id, idx, points, missed, lat, lng FROM france_guesses WHERE date = ?');
const sizeStmt = db.prepare('SELECT COUNT(*) AS n FROM france_day_places WHERE date = ?');
export const franceAnswers = (key) => answersStmt.all(key);
// Ouvre un lieu du salon pour un joueur, à l'instant commun du salon.
export const franceShow = (userId, key, idx, at) => markShownStmt.run(userId, key, idx, at);
export const franceSize = async (key) => Number((await sizeStmt.get(key)).n);

const dropLiveStmts = ['france_guesses', 'france_progress', 'france_day_places', 'france_days']
  .map((table) => db.prepare(`DELETE FROM ${table} WHERE date = ?`));
// Retire la partie France d'un salon. Appelé par la purge des vieux salons.
export async function dropFranceLive(key) {
  if (!isLive(key)) return;
  for (const stmt of dropLiveStmts) await stmt.run(key);
  placesCache.delete(key);
}

// ---- Classement du jour --------------------------------------------------

const boardStmt = db.prepare(`
  SELECT u.id, u.pseudo, u.kind, r.score, r.seconds
  FROM france_results r JOIN users u ON u.id = r.user_id
  WHERE r.date = ?
  ORDER BY r.score DESC, r.seconds ASC, r.completed_at ASC`);

export async function franceBoard(date, viewerId) {
  const rows = (await boardStmt.all(date)).map(({ id, ...row }, i) => ({ rank: i + 1, ...row, me: id === viewerId }));
  return { scope: 'france', date, rows };
}
