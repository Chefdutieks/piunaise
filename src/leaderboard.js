// Classements : du jour, des 7 derniers jours, général.

import { db } from './db.js';
import { shiftDate } from './game.js';

const dayStmt = db.prepare(`
  SELECT u.id, u.pseudo, u.kind, r.score, r.seconds
  FROM results r JOIN users u ON u.id = r.user_id
  WHERE r.date = ?
  ORDER BY r.score DESC, r.seconds ASC, r.completed_at ASC`);

const rangeStmt = db.prepare(`
  SELECT u.id, u.pseudo, u.kind,
         SUM(r.score) AS total, COUNT(*) AS games, MAX(r.score) AS best,
         ROUND(AVG(r.score)) AS average, SUM(r.seconds) AS seconds
  FROM results r JOIN users u ON u.id = r.user_id
  WHERE r.date >= ? AND r.date <= ?
  GROUP BY u.id
  ORDER BY total DESC, seconds ASC, u.id ASC`);

const datesStmt = db.prepare('SELECT user_id, date FROM results WHERE date <= ? ORDER BY user_id, date DESC');

// Résultats mis en mémoire jusqu'à la prochaine partie terminée.
const cache = new Map();
// Avance à chaque invalidation : un classement dont le calcul a commencé
// avant n'entre pas dans le cache, il a pu lire les résultats d'avant.
let epoch = 0;
export const invalidateLeaderboard = () => {
  epoch += 1;
  cache.clear();
};

// Jours joués d'affilée, en comptant une série encore ouverte : elle tient
// tant que le joueur a joué aujourd'hui ou hier.
async function streaks(today) {
  const out = new Map();
  let userId = null;
  let expected = null;
  for (const row of await datesStmt.all(today)) {
    if (row.user_id !== userId) {
      userId = row.user_id;
      expected = row.date === today || row.date === shiftDate(today, -1) ? row.date : null;
      out.set(userId, 0);
    }
    if (expected && row.date === expected) {
      out.set(userId, out.get(userId) + 1);
      expected = shiftDate(expected, -1);
    } else {
      expected = null;
    }
  }
  return out;
}

// Le tri SQL départage déjà les ex æquo par le temps : le rang suit l'ordre.
const ranked = (rows) => rows.map((row, i) => ({ rank: i + 1, ...row }));

async function compute(scope, today) {
  if (scope === 'day') return ranked(await dayStmt.all(today));
  if (scope === 'week') return ranked(await rangeStmt.all(shiftDate(today, -6), today));
  const streakOf = await streaks(today);
  return ranked((await rangeStmt.all('0000-00-00', today)).map((r) => ({ ...r, streak: streakOf.get(r.id) ?? 0 })));
}

export async function leaderboard(scope, today, viewerId) {
  const kind = ['day', 'week', 'all'].includes(scope) ? scope : 'day';
  const cacheKey = `${kind}:${today}`;
  let ranking = cache.get(cacheKey);
  if (!ranking) {
    const started = epoch;
    ranking = await compute(kind, today);
    if (started === epoch) {
      if (cache.size > 12) cache.clear();
      cache.set(cacheKey, ranking);
    }
  }
  // L'id interne ne sort pas : il sert seulement à marquer la ligne du joueur.
  const rows = ranking.map(({ id, ...row }) => ({ ...row, me: id === viewerId }));
  return { scope: kind, date: today, rows };
}
