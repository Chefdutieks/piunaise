// Gestion des pins perso, réservée aux comptes listés dans ADMIN_EMAILS.

import { CATEGORIES, PRECISIONS, db, now } from './db.js';
import { GameError, invalidatePinsCache } from './game.js';

const listStmt = db.prepare(`
  SELECT p.id, p.title, p.subtitle, p.hint, p.category, p.lat, p.lng, p.difficulty,
         p.tolerance_km, p.scale_km, p.active, p.created_at, p.last_used_on,
         (SELECT COUNT(*) FROM daily_pins dp WHERE dp.pin_id = p.id) AS uses
  FROM pins p WHERE p.source = 'custom' ORDER BY p.created_at DESC`);
const insertStmt = db.prepare(`
  INSERT INTO pins (source, title, subtitle, hint, category, lat, lng, difficulty, tolerance_km, scale_km, active, created_by, created_at)
  VALUES ('custom', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`);
const updateStmt = db.prepare(`
  UPDATE pins SET title = ?, subtitle = ?, hint = ?, category = ?, lat = ?, lng = ?,
                  difficulty = ?, tolerance_km = ?, scale_km = ?, active = ?
  WHERE id = ? AND source = 'custom'`);
const usesStmt = db.prepare('SELECT COUNT(*) AS n FROM daily_pins WHERE pin_id = ?');
const deleteStmt = db.prepare("DELETE FROM pins WHERE id = ? AND source = 'custom'");
const deactivateStmt = db.prepare("UPDATE pins SET active = 0 WHERE id = ? AND source = 'custom'");
const catalogStmt = db.prepare("SELECT category, COUNT(*) AS n FROM pins WHERE source = 'catalog' AND active = 1 GROUP BY category ORDER BY category");
const countsStmt = db.prepare(`
  SELECT (SELECT COUNT(*) FROM users) AS players,
         (SELECT COUNT(*) FROM dailies) AS dailies,
         (SELECT COUNT(*) FROM results) AS games`);

const precisionOf = (scaleKm) => Object.keys(PRECISIONS).find((k) => PRECISIONS[k].scale === scaleKm) ?? 'monde';

const toView = (row) => ({
  id: row.id,
  title: row.title,
  subtitle: row.subtitle,
  hint: row.hint,
  category: row.category,
  lat: row.lat,
  lng: row.lng,
  difficulty: row.difficulty,
  precision: precisionOf(row.scale_km),
  active: Boolean(row.active),
  uses: row.uses,
  lastUsedOn: row.last_used_on,
});

const text = (value, max, required, label) => {
  const out = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (required && !out) throw new GameError(`${label} est obligatoire.`);
  if (out.length > max) throw new GameError(`${label} dépasse ${max} caractères.`);
  return out || null;
};

function validate(body) {
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new GameError('Pose le pin sur la carte avant d\'enregistrer.');
  }
  // Le tirage est un hasard pur : la difficulté ne sert plus, la colonne
  // garde une valeur neutre.
  const difficulty = 3;
  const category = body.category ?? 'perso';
  if (!CATEGORIES[category]) throw new GameError('Thème inconnu.');
  const precision = PRECISIONS[body.precision ?? 'monde'];
  if (!precision) throw new GameError('Précision inconnue.');
  return {
    title: text(body.title, 70, true, 'Le titre'),
    subtitle: text(body.subtitle, 60, false, 'Le sous-titre'),
    hint: text(body.hint, 140, false, 'L\'indice'),
    category,
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    difficulty,
    tolerance: precision.tolerance,
    scale: precision.scale,
    active: body.active === false ? 0 : 1,
  };
}

export async function adminOverview() {
  const pins = await listStmt.all();
  const catalog = await catalogStmt.all();
  const counts = await countsStmt.get();
  return {
    pins: pins.map(toView),
    catalog: catalog.map((r) => ({ category: r.category, label: CATEGORIES[r.category]?.label ?? r.category, count: r.n })),
    counts,
    categories: Object.entries(CATEGORIES).map(([key, c]) => ({ key, label: c.label })),
    precisions: Object.entries(PRECISIONS).map(([key, p]) => ({ key, label: p.label })),
  };
}

export async function createPin(body, userId) {
  const p = validate(body);
  const row = await insertStmt.get(p.title, p.subtitle, p.hint, p.category, p.lat, p.lng, p.difficulty, p.tolerance, p.scale, p.active, userId, now());
  return row.id;
}

export async function updatePin(id, body) {
  const p = validate(body);
  const info = await updateStmt.run(p.title, p.subtitle, p.hint, p.category, p.lat, p.lng, p.difficulty, p.tolerance, p.scale, p.active, id);
  if (info.changes === 0) throw new GameError('Pin introuvable.', 404);
  invalidatePinsCache();
}

// Un pin jamais tiré est supprimé. Un pin déjà joué est seulement
// désactivé, pour garder l'historique des dailies passées.
export async function removePin(id) {
  const used = (await usesStmt.get(id)).n > 0;
  const info = await (used ? deactivateStmt.run(id) : deleteStmt.run(id));
  if (info.changes === 0) throw new GameError('Pin introuvable.', 404);
  invalidatePinsCache();
  return used ? 'deactivated' : 'deleted';
}
