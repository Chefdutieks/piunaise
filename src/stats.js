// Statistiques par thème : ce que chaque joueur réussit, lieu par lieu.
// Tout se lit dans les réponses des vraies parties. Les parties d'essai et
// de salon ne comptent pas, comme au classement.

import { CATEGORIES, THEMES, db, themeOf } from './db.js';
import { BONUS_MULTIPLIER, BONUS_PINS } from './game.js';

// Un joueur entre au classement d'un thème à partir de ce nombre de lieux :
// une moyenne sur deux réponses ne dit rien.
export const MIN_RANKED_PLACES = 5;
// Score à partir duquel un lieu compte comme "dans le mille", sur 100.
const BULLSEYE = 95;

// Points d'une réponse ramenés sur 100 : un bonus compte double au score de
// la partie, pas ici. Les bonus sont les 3 derniers lieux de chaque partie.
const BASE = `(CASE WHEN g.idx >= t.n - ${BONUS_PINS} THEN g.points * 1.0 / ${BONUS_MULTIPLIER} ELSE g.points END)`;

// Une ligne par joueur et par type de lieu.
const cellsStmt = db.prepare(`
  SELECT g.user_id AS id, p.category,
         COUNT(*) AS places,
         SUM(${BASE}) AS points,
         SUM(CASE WHEN ${BASE} >= ${BULLSEYE} THEN 1 ELSE 0 END) AS bullseyes,
         SUM(CASE WHEN g.missed = 1 THEN 1 ELSE 0 END) AS missed
  FROM guesses g
  JOIN daily_pins dp ON dp.date = g.date AND dp.idx = g.idx
  JOIN pins p ON p.id = dp.pin_id
  JOIN (SELECT date, COUNT(*) AS n FROM daily_pins GROUP BY date) t ON t.date = g.date
  WHERE g.date NOT LIKE 'essai-%' AND g.date NOT LIKE 'live-%'
  GROUP BY g.user_id, p.category`);
const playersStmt = db.prepare('SELECT id, pseudo, kind FROM users');

const EMPTY = { places: 0, points: 0, bullseyes: 0, missed: 0 };
const add = (a, b) => ({
  places: a.places + b.places, points: a.points + b.points, bullseyes: a.bullseyes + b.bullseyes, missed: a.missed + b.missed,
});
// Ce qui part vers la page : la moyenne sur 100 remplace la somme des points.
const summary = (sum) => (sum.places === 0 ? null : {
  places: sum.places, average: Math.round(sum.points / sum.places), bullseyes: sum.bullseyes, missed: sum.missed,
});

// Additionne les cellules par clé, pour un joueur et pour tous.
function tally(cells, keyOf, viewerId) {
  const mine = new Map();
  const all = new Map();
  for (const cell of cells) {
    const key = keyOf(cell);
    all.set(key, add(all.get(key) ?? EMPTY, cell));
    if (cell.id === viewerId) mine.set(key, add(mine.get(key) ?? EMPTY, cell));
  }
  return { mine, all };
}

// Classement d'un thème : les joueurs par moyenne, puis par nombre de lieux.
function rankTheme(cells, theme, players, viewerId) {
  const perPlayer = new Map();
  for (const cell of cells) {
    if (themeOf(cell.category) !== theme) continue;
    perPlayer.set(cell.id, add(perPlayer.get(cell.id) ?? EMPTY, cell));
  }
  return [...perPlayer]
    .filter(([id, sum]) => sum.places >= MIN_RANKED_PLACES && players.has(id))
    .map(([id, sum]) => ({ id, average: sum.points / sum.places, places: sum.places, bullseyes: sum.bullseyes }))
    .sort((a, b) => b.average - a.average || b.places - a.places || a.id - b.id)
    // L'id interne ne sort pas : il sert seulement à marquer la ligne du joueur.
    .map(({ id, average, ...row }, i) => ({
      rank: i + 1, pseudo: players.get(id).pseudo, kind: players.get(id).kind, average: Math.round(average), ...row, me: id === viewerId,
    }));
}

// Tableau de bord d'un joueur et classements par thème. viewerId peut être
// null : les moyennes de tous les joueurs et les classements restent lisibles.
export async function statsFor(viewerId) {
  const cells = await cellsStmt.all();
  const players = new Map((await playersStmt.all()).map((player) => [player.id, player]));
  const byTheme = tally(cells, (cell) => themeOf(cell.category), viewerId);
  const byCategory = tally(cells, (cell) => cell.category, viewerId);
  const whole = tally(cells, () => 'tout', viewerId);

  const themes = Object.entries(THEMES)
    .filter(([key]) => byTheme.all.has(key))
    .map(([key, theme]) => ({
      key, label: theme.label, mine: summary(byTheme.mine.get(key) ?? EMPTY), all: summary(byTheme.all.get(key)),
    }));
  const categories = Object.values(THEMES).flatMap((theme) => theme.categories)
    .filter((key) => byCategory.all.has(key))
    .map((key) => ({
      key, label: CATEGORIES[key]?.label ?? key, theme: themeOf(key),
      mine: summary(byCategory.mine.get(key) ?? EMPTY), all: summary(byCategory.all.get(key)),
    }));
  const boards = Object.fromEntries(themes.map(({ key }) => [key, rankTheme(cells, key, players, viewerId)]));
  return {
    me: summary(whole.mine.get('tout') ?? EMPTY),
    all: summary(whole.all.get('tout') ?? EMPTY),
    themes,
    categories,
    boards,
    minPlaces: MIN_RANKED_PLACES,
  };
}
