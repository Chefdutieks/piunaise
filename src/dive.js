// Plongée : un mode de jeu à part de la partie Classique. Chaque jour, une
// descente en cinq étages, la même pour tous : un pays sur la carte du
// monde, une ville de ce pays, puis trois lieux de plus en plus proches. La
// carte se resserre à chaque bonne réponse. Un seul chrono pour toute la
// descente, et la première réponse ratée l'arrête.
//
// Plongée a ses propres tables : elle ne touche ni au tirage ni au score de
// la partie Classique, ni à son classement.

import { CATEGORIES, db, now, themeOf, tx } from './db.js';
import {
  GameError, haversineKm, landing, MAX_POINTS, outsideZoneKm, rngFor, scoreFor, secondsUntilNextDaily, shuffled, todayStr, zoneOf,
} from './game.js';

// Les tables de Plongée sont créées avec les autres, dans db.js.

// ---- Règles --------------------------------------------------------------

// Un étage par ligne. reachKm : distance maximale entre le lieu de l'étage
// et celui de l'étage précédent, qui est aussi le rayon de la carte cadrée.
// scaleKm : à cette distance hors de la zone, il reste 37 points sur 100.
// Une réponse passe tant qu'elle reste à 0,69 fois l'échelle du bord de la
// zone : 200 km d'un pays, 70 km d'une ville, 4 km au dernier étage.
// L'étage n vaut n fois 100 points : descendre rapporte plus que traîner en
// surface.
export const STAGES = [
  { label: 'Pays', reachKm: null, scaleKm: 300, precision: 'monde' },
  { label: 'Ville', reachKm: null, scaleKm: 100, precision: 'pays' },
  { label: 'Région', reachKm: 400, scaleKm: 40, precision: 'pays' },
  { label: 'Alentours', reachKm: 120, scaleKm: 15, precision: 'pays' },
  { label: 'Voisinage', reachKm: 40, scaleKm: 6, precision: 'ville' },
];
// Une réponse est bonne à partir de 50 points sur 100. En dessous, la
// plongée s'arrête : les points de cette dernière réponse comptent quand même.
export const PASS_POINTS = 50;
// Un seul chrono pour les cinq étages.
export const DIVE_SECONDS = 90;
// Marge laissée au réseau, comme pour la partie Classique.
const LATE_GRACE_SECONDS = 3;

export const stagePoints = (idx, base) => base * (idx + 1);
export const DIVE_MAX = STAGES.reduce((sum, _, idx) => sum + stagePoints(idx, MAX_POINTS), 0);

// ---- Tirage de la plongée du jour ----------------------------------------

// Pays d'un lieu : le dernier morceau de son sous-titre ("Galice, Espagne").
// Un lieu à cheval sur plusieurs pays ("France et Espagne") n'en a aucun.
const countryOf = (pin) => (pin.subtitle ?? '').split(', ').pop();

// Les étages 2 à 5 ne prennent pas les chaînes de montagnes, trop étendues
// pour se loger dans un cadre serré, ni les aéroports, qui doublent leur ville.
// Rayon de zone au-delà duquel un lieu sans contour ne sert plus aux étages 4 et 5.
const TIGHT_ZONE_KM = 15;
const SKIPPED = new Set(['etat', 'pays', 'massif', 'aeroport', 'perso']);

const candidatesStmt = db.prepare(`
  SELECT id, title, subtitle, category, lat, lng, difficulty AS tier, tolerance_km, zone_a_km, zone_b_km, zone_rot_deg, zone_poly
  FROM pins WHERE source = 'catalog' AND active = 1 ORDER BY id`);
const playedCountriesStmt = db.prepare(`
  SELECT pin_id, MAX(date) AS last FROM dive_steps WHERE idx = 0 AND date < ? GROUP BY pin_id ORDER BY last, pin_id`);

// Tire une chaîne de 5 lieux pour un pays, ou null si le catalogue n'en a
// pas assez près les uns des autres. Chaque étage tombe entre un huitième
// et la totalité de sa portée : assez loin pour que la carte doive bouger,
// assez près pour tenir dans le cadre.
function chainFor(country, inside, rand) {
  // La ville doit tomber dans le cadre du pays : Honolulu ou Nouméa en
  // sortent, la carte ne permettrait pas de les viser.
  const box = countryBox(country);
  const cities = shuffled(inside.filter((p) => themeOf(p.category) === 'villes' && p.tier <= 2 && inBox(box, p)), rand);
  // Chaque étage tire au hasard parmi les lieux à portée : une ville qui
  // mène dans une impasse a droit à quelques autres essais.
  for (const city of cities.flatMap((c) => [c, c, c])) {
    const chain = [country, city];
    for (let idx = 2; idx < STAGES.length; idx++) {
      const from = chain.at(-1);
      const reach = STAGES[idx].reachKm;
      const near = inside.filter((p) => {
        if (chain.includes(p)) return false;
        // À partir de l'étage 4, un lieu étendu sans contour réel aurait pour
        // zone un grand cercle, qui couvrirait une bonne part du cadre.
        if (idx >= 3 && !p.zone_poly && p.tolerance_km > TIGHT_ZONE_KM) return false;
        const km = haversineKm(from.lat, from.lng, p.lat, p.lng);
        return km >= reach / 8 && km <= reach;
      });
      if (near.length === 0) break;
      chain.push(near[Math.floor(rand() * near.length)]);
    }
    if (chain.length === STAGES.length) return chain;
  }
  return null;
}

// Tire la plongée : un pays jamais plongé s'il en reste un qui permet cinq
// étages, sinon celui dont la dernière plongée est la plus ancienne.
// played : les pays déjà plongés, du plus ancien au plus récent.
export function drawDive(rows, rand, played = []) {
  const byCountry = new Map();
  for (const row of rows) {
    if (SKIPPED.has(row.category)) continue;
    const key = countryOf(row);
    if (!byCountry.has(key)) byCountry.set(key, []);
    byCountry.get(key).push(row);
  }
  // Pays connus ou moyens seulement : le premier étage doit rester abordable.
  const countries = rows.filter((row) => row.category === 'etat' && row.tier <= 2);
  const seen = new Map(played.map((id, i) => [id, i]));
  const fresh = shuffled(countries.filter((row) => !seen.has(row.id)), rand);
  const old = countries.filter((row) => seen.has(row.id)).sort((a, b) => seen.get(a.id) - seen.get(b.id));
  for (const country of [...fresh, ...old]) {
    const chain = chainFor(country, byCountry.get(country.title) ?? [], rand);
    if (chain) return chain.map((pin) => pin.id);
  }
  throw new GameError('Le catalogue ne permet aucune plongée.', 500);
}

const getDayStmt = db.prepare('SELECT date, number FROM dive_days WHERE date = ?');
const lastNumberStmt = db.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM dive_days');
const insertDayStmt = db.prepare('INSERT INTO dive_days (date, number, created_at) VALUES (?, ?, ?)');
const insertStepStmt = db.prepare('INSERT INTO dive_steps (date, idx, pin_id) VALUES (?, ?, ?)');

// Lieux qui peuvent entrer dans une plongée, avec ce qu'il faut pour cadrer la carte.
export const diveCandidates = () => candidatesStmt.all();


// Crée la plongée de la date au premier appel, puis la relit.
export async function ensureDive(date) {
  const known = await getDayStmt.get(date);
  if (known) return known;
  return tx(async () => {
    const existing = await getDayStmt.get(date);
    if (existing) return existing;
    const played = (await playedCountriesStmt.all(date)).map((r) => r.pin_id);
    const ids = drawDive(await diveCandidates(), rngFor(`plongee:${date}`), played);
    const day = { date, number: (await lastNumberStmt.get()).n + 1 };
    await insertDayStmt.run(day.date, day.number, now());
    for (const [idx, id] of ids.entries()) await insertStepStmt.run(date, idx, id);
    stepsCache.delete(date);
    return day;
  });
}

// ---- Cadre de la carte ---------------------------------------------------

const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;
// Marge autour du cadre, pour qu'un lieu au bord reste cliquable.
const FRAME_MARGIN = 0.12;

// Boîte [[ouest, sud], [est, nord]] autour d'une liste de points [lng, lat].
// Un ensemble qui traverse l'antiméridien (Russie, Fidji) garde des
// longitudes au-delà de 180 : MapLibre les accepte.
function boxOf(points) {
  const lats = points.map(([, lat]) => lat);
  const plain = points.map(([lng]) => lng);
  const shifted = plain.map((lng) => (lng < 0 ? lng + 360 : lng));
  const span = (lngs) => Math.max(...lngs) - Math.min(...lngs);
  const lngs = span(shifted) < span(plain) ? shifted : plain;
  let [w, e, s, n] = [Math.min(...lngs), Math.max(...lngs), Math.min(...lats), Math.max(...lats)];
  const padLng = (e - w) * FRAME_MARGIN;
  const padLat = (n - s) * FRAME_MARGIN;
  [w, e, s, n] = [w - padLng, e + padLng, Math.max(-85, s - padLat), Math.min(85, n + padLat)];
  if (w >= 180) [w, e] = [w - 360, e - 360];
  return [[round(w), round(s)], [round(e), round(n)]];
}
const round = (x) => Math.round(x * 1000) / 1000;

// Vrai si le lieu tombe dans la boîte, y compris de l'autre côté de l'antiméridien.
const inBox = ([[w, s], [e, n]], { lat, lng }) => lat >= s && lat <= n && [lng, lng + 360, lng - 360].some((x) => x >= w && x <= e);

// Boîte d'un cercle de rayon km.
function circleBox(lat, lng, km) {
  const dLat = km / KM_PER_DEG_LAT;
  const dLng = km / (KM_PER_DEG_LNG * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  return boxOf([[lng - dLng, lat - dLat], [lng + dLng, lat + dLat]]);
}

// Cadre d'un pays : son plus grand anneau, pour que l'Alaska ou la Guyane
// n'étirent pas la carte de tout un océan. Sans contour, un cercle.
function countryBox(pin) {
  const { rings, aKm } = zoneOf(pin);
  if (!rings) return circleBox(pin.lat, pin.lng, Math.max(150, aKm * 2));
  const area = (ring) => {
    const lngs = ring.map(([lng]) => lng);
    const lats = ring.map(([, lat]) => lat);
    return (Math.max(...lngs) - Math.min(...lngs)) * (Math.max(...lats) - Math.min(...lats));
  };
  const largest = rings.reduce((best, ring) => (area(ring) > area(best) ? ring : best));
  return boxOf(largest);
}

// Cadre de l'étage idx : le monde, puis le pays, puis un cercle autour du
// lieu de l'étage précédent.
function frameOf(steps, idx) {
  if (idx === 0) return null;
  if (idx === 1) return countryBox(steps[0]);
  const from = steps[idx - 1];
  return circleBox(from.lat, from.lng, STAGES[idx].reachKm);
}

// ---- Partie d'un joueur --------------------------------------------------

const stepsStmt = db.prepare(`
  SELECT ds.idx, p.id, p.title, p.subtitle, p.category, p.lat, p.lng, p.tolerance_km, p.scale_km,
         p.zone_a_km, p.zone_b_km, p.zone_rot_deg, p.zone_poly, p.blurb, p.wiki_page
  FROM dive_steps ds JOIN pins p ON p.id = ds.pin_id
  WHERE ds.date = ? ORDER BY ds.idx`);
const stepsCache = new Map();

async function stepsFor(date) {
  await ensureDive(date);
  if (!stepsCache.has(date)) {
    if (stepsCache.size > 4) stepsCache.clear();
    stepsCache.set(date, await stepsStmt.all(date));
  }
  return stepsCache.get(date);
}

const runStmt = db.prepare('SELECT spent, shown_at, score, depth, seconds, completed_at FROM dive_runs WHERE user_id = ? AND date = ?');
const startRunStmt = db.prepare('INSERT INTO dive_runs (user_id, date, spent, shown_at) VALUES (?, ?, 0, ?) ON CONFLICT DO NOTHING');
const openStageStmt = db.prepare('UPDATE dive_runs SET shown_at = ? WHERE user_id = ? AND date = ? AND shown_at IS NULL AND completed_at IS NULL');
const closeStageStmt = db.prepare('UPDATE dive_runs SET spent = ?, shown_at = NULL WHERE user_id = ? AND date = ?');
const guessesStmt = db.prepare(`
  SELECT idx, lat, lng, dist_km, base, points, seconds, missed FROM dive_guesses WHERE user_id = ? AND date = ? ORDER BY idx`);
const insertGuessStmt = db.prepare(`
  INSERT INTO dive_guesses (user_id, date, idx, lat, lng, dist_km, base, points, seconds, missed, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const finishRunStmt = db.prepare('UPDATE dive_runs SET score = ?, depth = ?, seconds = ?, completed_at = ? WHERE user_id = ? AND date = ?');

// Secondes comptées au chrono : les étages déjà répondus, plus l'étage en
// cours depuis son ouverture.
const elapsedOf = (run, at = Date.now()) => run.spent + (run.shown_at == null ? 0 : Math.max(0, (at - run.shown_at) / 1000));

// Ce que le joueur voit avant de répondre : le nom, l'étage et le cadre de
// la carte. Le cadre se déduit du lieu précédent, déjà dévoilé.
const prompt = (steps, idx) => ({
  idx,
  stage: STAGES[idx].label,
  title: steps[idx].title,
  // Le pays du premier étage n'a pas de sous-titre. Ensuite, seule la région
  // s'affiche : le pays est déjà connu.
  subtitle: idx === 0 ? null : (steps[idx].subtitle ?? '').split(', ').slice(0, -1).join(', ') || null,
  category: steps[idx].category,
  categoryLabel: CATEGORIES[steps[idx].category]?.label ?? steps[idx].category,
  multiplier: idx + 1,
  // Zoom maximal du cadrage de la réponse, avec les mots de la partie Classique.
  precision: STAGES[idx].precision,
  frame: frameOf(steps, idx),
});

const reveal = (steps, guess) => {
  const pin = steps[guess.idx];
  return {
    ...prompt(steps, guess.idx),
    missed: Boolean(guess.missed),
    guess: guess.missed ? null : { lat: guess.lat, lng: guess.lng },
    target: { lat: pin.lat, lng: pin.lng },
    ...landing(pin, guess),
    zone: zoneOf(pin),
    info: pin.blurb
      ? { text: pin.blurb, url: `https://fr.wikipedia.org/wiki/${encodeURIComponent(pin.wiki_page.replaceAll(' ', '_'))}` }
      : null,
    distKm: guess.dist_km,
    base: guess.base,
    points: guess.points,
    passed: !guess.missed && guess.base >= PASS_POINTS,
    seconds: guess.seconds,
  };
};

// État de la plongée du jour pour un joueur. Avec open = true, le chrono
// démarre à la première lecture, et chaque lecture après une réponse ouvre
// l'étage suivant et relance le chrono.
export async function getDiveState(userId, date, { open = true } = {}) {
  const day = await ensureDive(date);
  const steps = await stepsFor(date);
  if (open) {
    await startRunStmt.run(userId, date, Date.now());
    await openStageStmt.run(Date.now(), userId, date);
  }
  let run = await runStmt.get(userId, date);
  // Temps écoulé, onglet fermé : la plongée se ferme ici, sur un étage manqué.
  if (run && !run.completed_at && run.shown_at != null && elapsedOf(run) > DIVE_SECONDS + LATE_GRACE_SECONDS) {
    const played = (await guessesStmt.all(userId, date)).length;
    await submitDive(userId, date, played, null, null, { today: date }).catch((err) => {
      if (!(err instanceof GameError)) throw err;
    });
    run = await runStmt.get(userId, date);
  }
  const guesses = await guessesStmt.all(userId, date);
  const done = guesses.map((g) => reveal(steps, g));
  const last = done.at(-1);
  const finished = Boolean(run?.completed_at);
  const current = !finished && run?.shown_at != null && open ? prompt(steps, guesses.length) : null;
  return {
    mode: 'plongee',
    date,
    number: day.number,
    stages: STAGES.map((s, idx) => ({ label: s.label, multiplier: idx + 1 })),
    total: STAGES.length,
    limitSeconds: DIVE_SECONDS,
    passPoints: PASS_POINTS,
    maxScore: DIVE_MAX,
    started: Boolean(run),
    // Un étage est ouvert et son chrono tourne.
    running: Boolean(run && !finished && run.shown_at != null),
    elapsedSeconds: run ? Math.min(DIVE_SECONDS, finished ? run.seconds : elapsedOf(run)) : 0,
    score: done.reduce((sum, d) => sum + d.points, 0),
    depth: done.filter((d) => d.passed).length,
    done,
    current,
    finished,
    // Pourquoi la plongée s'est arrêtée : temps écoulé, réponse ratée, ou fond atteint.
    end: finished ? (last && !last.passed ? (last.missed ? 'temps' : 'rate') : 'fond') : null,
    nextInSeconds: secondsUntilNextDaily(),
  };
}

// Enregistre la réponse à l'étage idx. Renvoie true si la plongée est finie.
export async function submitDive(userId, date, idx, lat, lng, { today = todayStr() } = {}) {
  if (date !== today) throw new GameError('La plongée a changé. Recharge la page.', 409);
  if (!Number.isInteger(idx) || idx < 0 || idx >= STAGES.length) throw new GameError('Étage invalide.');
  const placed = lat != null && lng != null;
  if (placed && (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)) {
    throw new GameError('Position invalide.');
  }
  const steps = await stepsFor(date);
  return tx(async () => {
    const run = await runStmt.get(userId, date);
    if (!run) throw new GameError('La plongée n\'est pas encore ouverte.', 409);
    if (run.completed_at) throw new GameError('La plongée est déjà finie.', 409);
    const guesses = await guessesStmt.all(userId, date);
    if (idx !== guesses.length || run.shown_at == null) throw new GameError('Cet étage est déjà joué ou pas encore ouvert.', 409);
    const elapsed = elapsedOf(run);
    const seconds = Math.min(DIVE_SECONDS, elapsed);
    const pin = steps[idx];
    let base = 0;
    let missed = 1;
    let distKm = 0;
    if (placed && elapsed <= DIVE_SECONDS + LATE_GRACE_SECONDS) {
      distKm = haversineKm(lat, lng, pin.lat, pin.lng);
      base = scoreFor(outsideZoneKm(pin, lat, lng), 0, STAGES[idx].scaleKm);
      missed = 0;
    }
    const points = stagePoints(idx, base);
    await insertGuessStmt.run(userId, date, idx, missed ? null : lat, missed ? null : lng, distKm, base, points, seconds, missed, now());
    await closeStageStmt.run(seconds, userId, date);
    const over = missed || base < PASS_POINTS || idx === STAGES.length - 1 || elapsed >= DIVE_SECONDS;
    if (!over) return false;
    const all = [...guesses, { base, points, missed }];
    const score = all.reduce((sum, g) => sum + g.points, 0);
    const depth = all.filter((g) => !g.missed && g.base >= PASS_POINTS).length;
    await finishRunStmt.run(score, depth, seconds, now(), userId, date);
    return true;
  });
}

// ---- Classement ----------------------------------------------------------

const boardStmt = db.prepare(`
  SELECT u.id, u.pseudo, u.kind, r.score, r.depth, r.seconds
  FROM dive_runs r JOIN users u ON u.id = r.user_id
  WHERE r.date = ? AND r.completed_at IS NOT NULL
  ORDER BY r.score DESC, r.seconds ASC, r.completed_at ASC`);

export async function diveBoard(date, viewerId) {
  const rows = (await boardStmt.all(date)).map(({ id, ...row }, i) => ({ rank: i + 1, ...row, me: id === viewerId }));
  return { scope: 'plongee', date, rows };
}
