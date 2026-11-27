// Journal et suivi. Chaque action notable donne une ligne dans la sortie du
// serveur (lisible par "docker logs") et, pour les actions de joueur, une
// ligne dans la table events, que la page de suivi de l'admin lit.
//
// Aucune adresse IP n'est écrite, ni dans le journal ni en base.

import { createHash, randomBytes } from 'node:crypto';
import { db, getMeta, now, setMeta } from './db.js';
import { todayStr } from './game.js';

const RETENTION_DAYS = 180;

// ---- Journal : une ligne par action, au format clé=valeur ----------------

function format(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(2);
  if (typeof value === 'boolean') return value ? 'oui' : 'non';
  const text = String(value);
  return /^[\p{L}\p{N}._:/@+-]+$/u.test(text) ? text : JSON.stringify(text);
}

// Écrit "2026-11-27T16:42:03.120Z reponse joueur=12 pseudo=camille lieu=3 ...".
// Chaque requête et chaque action de joueur passe par ici : une seule forme
// de ligne, facile à filtrer avec grep.
export function logLine(type, fields = {}) {
  const parts = Object.entries(fields)
    .map(([key, value]) => [key, format(value)])
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${key}=${value}`);
  console.log([new Date().toISOString(), type, ...parts].join(' '));
}

// ---- Visiteur anonyme ----------------------------------------------------

// Secret tiré une fois et gardé en base, pour que l'empreinte d'un visiteur
// reste la même après un redémarrage dans la journée.
let secret = await getMeta('visitor_secret');
if (!secret) {
  secret = randomBytes(24).toString('hex');
  await setMeta('visitor_secret', secret);
}

// Empreinte d'un visiteur pour la journée : elle permet de compter les
// visiteurs distincts sans cookie et sans garder l'adresse IP. Le jour entre
// dans le calcul, donc une même personne a une autre empreinte le lendemain.
export function visitorOf(ip, userAgent, day = todayStr()) {
  return createHash('sha256').update(`${secret}|${day}|${ip}|${userAgent}`).digest('hex').slice(0, 12);
}

// Appareil, système et navigateur, lus grossièrement dans l'en-tête User-Agent.
export function deviceOf(userAgent = '') {
  const ua = String(userAgent);
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
      : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
        : /Windows/.test(ua) ? 'Windows'
          : /Linux|CrOS/.test(ua) ? 'Linux' : 'autre';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
      : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
        : /Safari\//.test(ua) ? 'Safari' : 'autre';
  const device = /iPad|Tablet/.test(ua) ? 'tablette' : /Mobi|iPhone|Android/.test(ua) ? 'téléphone' : 'ordinateur';
  return { device, os, browser };
}

// ---- Événements en base --------------------------------------------------

const insertStmt = db.prepare('INSERT INTO events (at, day, type, user_id, pseudo, visitor, data) VALUES (?, ?, ?, ?, ?, ?, ?)');
const purgeStmt = db.prepare('DELETE FROM events WHERE at < ?');

// Enregistre un événement : une ligne de journal et une ligne en base.
// who : { user, visitor }, l'un ou l'autre ou les deux.
// data : détails propres à l'événement, gardés en JSON.
// Un suivi qui échoue ne doit jamais faire échouer la requête du joueur.
export async function track(type, who = {}, data = {}) {
  const user = who.user ?? null;
  logLine(type, { joueur: user?.id, pseudo: user?.pseudo, visiteur: who.visitor, ...data });
  try {
    await insertStmt.run(now(), todayStr(), type, user?.id ?? null, user?.pseudo ?? null, who.visitor ?? null, JSON.stringify(data));
  } catch (err) {
    console.error(`suivi : événement ${type} non enregistré (${err.message})`);
  }
}

export const purgeOldEvents = async () => purgeStmt.run(new Date(Date.now() - RETENTION_DAYS * 86400e3).toISOString());

// ---- Lecture pour la page de suivi ---------------------------------------

const parse = (row) => ({ ...row, data: row.data ? JSON.parse(row.data) : {} });

// Derniers événements, du plus récent au plus ancien.
// type : un type précis. search : morceau de pseudo. before : id plafond.
export async function recentEvents({ type = null, search = null, before = null, limit = 200 } = {}) {
  const where = [];
  const params = [];
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (search) {
    where.push('LOWER(pseudo) LIKE ?');
    params.push(`%${String(search).toLowerCase().replace(/[%_]/g, '')}%`);
  }
  if (before) {
    where.push('id < ?');
    params.push(Number(before));
  }
  const capped = Math.max(1, Math.min(500, Number(limit) || 200));
  const sql = `SELECT id, at, day, type, user_id, pseudo, visitor, data FROM events
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${capped}`;
  return (await db.prepare(sql).all(...params)).map(parse);
}

const typeCountsStmt = db.prepare('SELECT type, COUNT(*) AS n FROM events WHERE day = ? GROUP BY type ORDER BY n DESC');
const visitsStmt = db.prepare("SELECT day, COUNT(*) AS visits, COUNT(DISTINCT visitor) AS visitors FROM events WHERE type = 'visite' AND day >= ? GROUP BY day");
const startedStmt = db.prepare('SELECT date, COUNT(DISTINCT user_id) AS n FROM guesses WHERE date >= ? AND LENGTH(date) = 10 GROUP BY date');
const finishedStmt = db.prepare('SELECT date, COUNT(*) AS n, AVG(score) AS score, AVG(seconds) AS seconds FROM results WHERE date >= ? AND LENGTH(date) = 10 GROUP BY date');
const newPlayersStmt = db.prepare('SELECT created_at FROM users WHERE created_at >= ?');
const placesStmt = db.prepare(`
  SELECT dp.idx, p.title, p.category,
    COUNT(g.user_id) AS answers,
    SUM(CASE WHEN g.missed = 1 THEN 1 ELSE 0 END) AS missed,
    AVG(CASE WHEN g.missed = 1 THEN NULL ELSE g.dist_km END) AS dist_km,
    AVG(g.points) AS points,
    AVG(g.seconds) AS seconds
  FROM daily_pins dp
  JOIN pins p ON p.id = dp.pin_id
  LEFT JOIN guesses g ON g.date = dp.date AND g.idx = dp.idx
  WHERE dp.date = ?
  GROUP BY dp.idx, p.title, p.category
  ORDER BY dp.idx`);

// Tableau de bord : les `days` derniers jours, puis le détail d'aujourd'hui.
// Les parties viennent des tables du jeu, exactes depuis le premier jour.
// Les visites viennent des événements, donc de la mise en place du suivi.
export async function overview(days = 14, today = todayStr()) {
  const dates = [];
  for (let back = 0; back < days; back++) {
    const d = new Date(`${today}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - back);
    dates.push(d.toISOString().slice(0, 10));
  }
  const first = dates.at(-1);
  const byDay = (rows, key) => new Map(rows.map((row) => [row[key], row]));
  const visits = byDay(await visitsStmt.all(first), 'day');
  const started = byDay(await startedStmt.all(first), 'date');
  const finished = byDay(await finishedStmt.all(first), 'date');
  // La date d'inscription est en UTC : le jour de jeu se calcule ici, dans
  // le fuseau du jeu, pour qu'une inscription à 0 h 30 tombe le bon jour.
  const created = new Map();
  for (const { created_at: at } of await newPlayersStmt.all(`${shiftBack(first)}T00:00:00.000Z`)) {
    const day = todayStr(new Date(at));
    created.set(day, (created.get(day) ?? 0) + 1);
  }
  const places = await placesStmt.all(today);
  return {
    today,
    days: dates.map((date) => ({
      date,
      visitors: Number(visits.get(date)?.visitors ?? 0),
      visits: Number(visits.get(date)?.visits ?? 0),
      newPlayers: created.get(date) ?? 0,
      started: Number(started.get(date)?.n ?? 0),
      finished: Number(finished.get(date)?.n ?? 0),
      avgScore: finished.has(date) ? Math.round(Number(finished.get(date).score)) : null,
      avgSeconds: finished.has(date) ? Math.round(Number(finished.get(date).seconds)) : null,
    })),
    places: places.map((row) => ({
      idx: Number(row.idx),
      title: row.title,
      category: row.category,
      answers: Number(row.answers),
      missed: Number(row.missed ?? 0),
      distKm: row.dist_km == null ? null : Math.round(Number(row.dist_km)),
      points: row.points == null ? null : Math.round(Number(row.points)),
      seconds: row.seconds == null ? null : Math.round(Number(row.seconds) * 10) / 10,
    })),
    types: (await typeCountsStmt.all(today)).map((row) => ({ type: row.type, count: Number(row.n) })),
  };
}

// Veille du premier jour demandé : la borne UTC part un jour plus tôt, pour
// ne perdre aucune inscription à cause du décalage horaire.
function shiftBack(date) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
