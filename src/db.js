// Base du jeu : schéma, catalogue de départ, outils. Le moteur (SQLite ou
// Postgres) est choisi dans store.js.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config, ROOT } from './config.js';
import { anchorInside } from './shape.js';
import { openStore } from './store.js';

// Rayon de tolérance (score plein) par thème, en km. Un lac ou une île
// sont de grandes surfaces réduites à un point : la tolérance compense.
// Le type sert seulement d'étiquette au joueur : le tirage n'en tient pas compte.
// tolerance = rayon en km du cercle de score plein. Pour un lieu ponctuel,
// il est serré. Un lieu étendu (lac, île, parc, massif, site naturel) reçoit
// à la place un ovale calé sur son contour, lu dans catalog/zones.json.
export const CATEGORIES = {
  capitale: { label: 'Capitale', tolerance: 15 },
  ville: { label: 'Ville', tolerance: 15 },
  parc: { label: 'Parc national', tolerance: 30 },
  monument: { label: 'Monument', tolerance: 10 },
  chateau: { label: 'Château', tolerance: 10 },
  pont: { label: 'Pont', tolerance: 10 },
  stade: { label: 'Stade', tolerance: 10 },
  aeroport: { label: 'Aéroport', tolerance: 12 },
  musee: { label: 'Musée', tolerance: 10 },
  unesco: { label: 'Patrimoine mondial', tolerance: 20 },
  montagne: { label: 'Montagne ou volcan', tolerance: 20 },
  massif: { label: 'Chaîne de montagnes', tolerance: 40 },
  lac: { label: 'Lac', tolerance: 25 },
  cascade: { label: 'Cascade', tolerance: 15 },
  pays: { label: 'Pays insulaire', tolerance: 30 },
  // Un pays se note sur son vrai contour. Hors de ses frontières, les points
  // baissent deux fois plus vite que pour un autre lieu : se tromper de pays
  // doit coûter. La tolérance ne sert qu'aux micro-États, joués comme un point.
  etat: { label: 'Pays', tolerance: 25, scale: 500 },
  ile: { label: 'Île', tolerance: 25 },
  vallee: { label: 'Vallée', tolerance: 40 },
  nature: { label: 'Site naturel', tolerance: 30 },
  // Ancien type du premier catalogue, gardé pour les parties déjà jouées.
  eau: { label: 'Lac ou cascade', tolerance: 25 },
  perso: { label: 'Pin perso', tolerance: 25 },
};

// Les thèmes regroupent les types de lieux. Ils servent au tirage, qui dose
// une partie par thème, et aux statistiques des joueurs. L'ordre est celui
// de l'affichage.
export const THEMES = {
  villes: { label: 'Villes', categories: ['capitale', 'ville'] },
  pays: { label: 'Pays', categories: ['etat', 'pays'] },
  sites: { label: 'Monuments et sites', categories: ['monument', 'chateau', 'pont', 'stade', 'aeroport', 'musee', 'unesco'] },
  nature: { label: 'Nature', categories: ['parc', 'montagne', 'massif', 'lac', 'cascade', 'ile', 'vallee', 'nature', 'eau'] },
  perso: { label: 'Pins perso', categories: ['perso'] },
};
const THEME_OF = new Map(Object.entries(THEMES).flatMap(([key, theme]) => theme.categories.map((category) => [category, key])));
export const themeOf = (category) => THEME_OF.get(category) ?? 'perso';

// Échelle de décroissance du score : à scale km de la zone de tolérance,
// il reste 37 % des points.
export const PRECISIONS = {
  monde: { label: 'Monde', tolerance: 25, scale: 1000 },
  pays: { label: 'Pays', tolerance: 5, scale: 150 },
  ville: { label: 'Ville', tolerance: 0.15, scale: 3 },
};

// À incrémenter quand les règles de zone ci-dessus changent : le catalogue
// est alors rechargé au démarrage, même si ses fichiers n'ont pas bougé.
const ZONE_RULES = 4;
// Niveau de notoriété d'un lieu, rangé dans la colonne difficulty : 1 =
// connu, 2 = moyen, 3 = difficile. La mesure est le nombre de Wikipédia qui
// ont une page sur le lieu (champ links du catalogue). Les seuils [connu,
// moyen] diffèrent par type : une ville dépasse vite 100 pages grâce aux
// ébauches créées par des robots, un parc national très célèbre en a 80.
const FAME_CUTS = {
  capitale: [170, 0],
  ville: [150, 105],
  parc: [60, 35],
  monument: [85, 55],
  chateau: [70, 45],
  pont: [70, 45],
  stade: [75, 55],
  aeroport: [80, 60],
  musee: [80, 55],
  unesco: [85, 55],
  montagne: [85, 55],
  massif: [85, 55],
  lac: [85, 55],
  cascade: [70, 40],
  pays: [275, 205],
  ile: [90, 60],
  vallee: [55, 33],
  nature: [80, 50],
};
const DRAW_RULES = 6;

// Niveau d'un pays. Tous ont une page dans 250 Wikipédia : le nombre de
// pages ne les sépare pas, et les lectures suivent l'actualité. La liste des
// pays connus est donc écrite à la main, pour des joueurs francophones. Les
// pays difficiles sont les petits et les peu peuplés, sauf quelques-uns que
// l'actualité ou le tourisme ont fait connaître. Le reste est moyen.
const KNOWN_COUNTRIES = new Set([
  'France', 'Espagne', 'Portugal', 'Italie', 'Allemagne', 'Royaume-Uni', 'Irlande', 'Belgique', 'Pays-Bas',
  'Luxembourg', 'Suisse', 'Autriche', 'Danemark', 'Norvège', 'Suède', 'Finlande', 'Islande', 'Pologne', 'Grèce',
  'Turquie', 'Russie', 'Ukraine', 'Maroc', 'Algérie', 'Tunisie', 'Égypte', 'Sénégal', 'Afrique du Sud',
  'Madagascar', 'États-Unis', 'Canada', 'Mexique', 'Cuba', 'Brésil', 'Argentine', 'Chili', 'Chine', 'Japon',
  'Inde', 'Australie', 'Nouvelle-Zélande', 'Arabie saoudite', 'Israël',
]);
const MEDIUM_COUNTRIES = new Set([
  'Taïwan', 'Liban', 'Croatie', 'Haïti', 'Qatar', 'Serbie', 'Bulgarie', 'Albanie', 'Uruguay', 'Panama', 'Palestine',
]);
const SMALL_COUNTRY = { pop: 8_000_000, area: 300_000, tiny: 60_000 };

export function countryTier(pin) {
  if (KNOWN_COUNTRIES.has(pin.title)) return 1;
  if (MEDIUM_COUNTRIES.has(pin.title)) return 2;
  const small = (pin.pop < SMALL_COUNTRY.pop && pin.area < SMALL_COUNTRY.area) || pin.area < SMALL_COUNTRY.tiny;
  return small ? 3 : 2;
}

// Une ville entre au tirage par sa notoriété ou par sa place dans son pays :
// capitale économique, deuxième ou troisième ville. rank est son rang de
// population dans le pays, capitale comprise. Les autres villes du catalogue
// ne sont jamais tirées : ce sont surtout des petites villes dont des robots
// ont rempli les pages Wikipédia, que personne ne sait placer.
// Petite ville : lectures sur 60 jours des pages française et anglaise à
// partir desquelles elle se joue au niveau moyen, puis au niveau difficile.
const SMALL_TOWN = 30_000;
const SMALL_TOWN_VIEWS = [25_000, 12_000];

export function cityTier(pin) {
  const links = pin.links ?? 0;
  const rank = pin.rank ?? 99;
  const pop = pin.pop ?? 0;
  // Kurów (3 000 habitants) ou Montsoreau ont plus de 150 pages Wikipédia,
  // toutes écrites par des robots. Sous 30 000 habitants, le nombre de pages
  // ne vaut rien : on regarde combien de lecteurs les ouvrent. Saint-Tropez
  // en compte 31 000 en 60 jours, Kurów 700. Une population inconnue ne
  // disqualifie pas.
  if (pin.pop !== undefined && pop < SMALL_TOWN) {
    const views = pin.views ?? 0;
    return views >= SMALL_TOWN_VIEWS[0] ? 2 : views >= SMALL_TOWN_VIEWS[1] ? 3 : null;
  }
  if (links >= 150) return 1;
  if (rank <= 2 && pop >= 1_000_000 && links >= 100) return 1;
  if (links >= 120 || (links >= 105 && pop >= 200_000)) return 2;
  if (rank <= 3 && pop >= 300_000) return 2;
  if (rank <= 6 && pop >= 100_000) return 3;
  if (links >= 105 || (links >= 90 && pop >= 500_000)) return 3;
  return null;
}

// Niveau d'un lieu, ou null s'il ne doit pas être tiré.
export function tierOf(pin) {
  if (pin.category === 'ville') return cityTier(pin);
  if (pin.category === 'etat') return countryTier(pin);
  const [known, medium] = FAME_CUTS[pin.category] ?? [Infinity, Infinity];
  const links = pin.links ?? 0;
  return links >= known ? 1 : links >= medium ? 2 : 3;
}

// Un lieu étendu sans contour connu reçoit un cercle de même surface que
// lui : rayon = côté moyen / racine de pi.
const EQUAL_AREA_RADIUS = 1 / Math.sqrt(Math.PI);
const MAX_CIRCLE_KM = 600;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('google', 'guest')),
    google_sub TEXT UNIQUE,
    email TEXT,
    pseudo TEXT NOT NULL,
    pseudo_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS identities (
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (provider, subject),
    UNIQUE (user_id, provider)
  );
  CREATE INDEX IF NOT EXISTS identities_by_email ON identities (email);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pins (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('catalog', 'custom')),
    ext_id TEXT UNIQUE,
    title TEXT NOT NULL,
    subtitle TEXT,
    hint TEXT,
    category TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    difficulty INTEGER NOT NULL CHECK (difficulty BETWEEN 1 AND 5),
    tolerance_km REAL NOT NULL,
    scale_km REAL NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    last_used_on TEXT
  );
  CREATE INDEX IF NOT EXISTS pins_pick ON pins (source, active, category, difficulty);
  CREATE TABLE IF NOT EXISTS dailies (
    date TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS daily_pins (
    date TEXT NOT NULL REFERENCES dailies(date),
    idx INTEGER NOT NULL,
    pin_id INTEGER NOT NULL REFERENCES pins(id),
    PRIMARY KEY (date, idx)
  );
  CREATE TABLE IF NOT EXISTS progress (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    idx INTEGER NOT NULL,
    shown_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, date, idx)
  );
  CREATE TABLE IF NOT EXISTS guesses (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    idx INTEGER NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    dist_km REAL NOT NULL,
    points INTEGER NOT NULL,
    seconds REAL NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, date, idx)
  );
  CREATE TABLE IF NOT EXISTS results (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    score INTEGER NOT NULL,
    seconds REAL NOT NULL,
    completed_at TEXT NOT NULL,
    PRIMARY KEY (user_id, date)
  );
  CREATE INDEX IF NOT EXISTS results_by_date ON results (date, score DESC);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    day TEXT NOT NULL,
    type TEXT NOT NULL,
    user_id INTEGER,
    pseudo TEXT,
    visitor TEXT,
    data TEXT
  );
  CREATE INDEX IF NOT EXISTS events_by_day ON events (day, type);
  -- Mode Plongée (src/dive.js) : ses propres tables, à part de la partie Classique.
  CREATE TABLE IF NOT EXISTS dive_days (
    date TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dive_steps (
    date TEXT NOT NULL REFERENCES dive_days(date),
    idx INTEGER NOT NULL,
    pin_id INTEGER NOT NULL REFERENCES pins(id),
    PRIMARY KEY (date, idx)
  );
  CREATE TABLE IF NOT EXISTS dive_runs (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    -- Chrono : secondes déjà passées sur les étages répondus, et moment où
    -- l'étage en cours s'est ouvert. Vide entre deux étages : le temps de
    -- regarder la réponse ne compte pas.
    spent REAL NOT NULL DEFAULT 0,
    shown_at INTEGER,
    score INTEGER NOT NULL DEFAULT 0,
    depth INTEGER NOT NULL DEFAULT 0,
    seconds REAL,
    completed_at TEXT,
    PRIMARY KEY (user_id, date)
  );
  CREATE INDEX IF NOT EXISTS dive_runs_by_date ON dive_runs (date, score DESC);
  CREATE TABLE IF NOT EXISTS dive_guesses (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    idx INTEGER NOT NULL,
    lat REAL,
    lng REAL,
    dist_km REAL NOT NULL,
    base INTEGER NOT NULL,
    points INTEGER NOT NULL,
    seconds REAL NOT NULL,
    missed INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, date, idx)
  );
`;

// La base : un fichier SQLite par défaut, ou Postgres quand DATABASE_URL est
// défini. Tous les appels sont asynchrones, quel que soit le moteur.
export const db = await openStore({
  sqliteFile: join(config.dataDir, 'punaise.db'),
  databaseUrl: config.databaseUrl,
  caFile: config.databaseCaFile,
});
await db.exec(SCHEMA);

// Colonnes ajoutées après la première version. Une base ancienne les reçoit
// au démarrage, une base neuve aussi.
const ADDED_COLUMNS = [
  // Ovale de score plein d'un lieu étendu. Vide pour un lieu ponctuel.
  ['pins', 'zone_a_km', 'REAL'],
  ['pins', 'zone_b_km', 'REAL'],
  ['pins', 'zone_rot_deg', 'REAL'],
  // Contour réel d'un lieu étendu : des anneaux [lng, lat] en JSON.
  ['pins', 'zone_poly', 'TEXT'],
  // Court texte sur le lieu et titre de son article Wikipédia en français.
  ['pins', 'blurb', 'TEXT'],
  ['pins', 'wiki_page', 'TEXT'],
  // Part du score gardée grâce à la vitesse, entre 0,7 et 1.
  ['guesses', 'speed', 'REAL'],
  // 1 quand le temps s'est écoulé sans punaise posée : le lieu vaut zéro.
  ['guesses', 'missed', 'INTEGER'],
];
for (const [table, column, type] of ADDED_COLUMNS) {
  if (!(await db.hasColumn(table, column))) await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

// Table identities : une ligne par fournisseur de connexion relié à un joueur
// (Google, Apple...), avec son adresse quand le fournisseur la garantit. Elle
// remplace users.google_sub, qui ne connaissait que Google. Les comptes créés
// avant elle y sont recopiés au démarrage, une seule fois chacun.
await db.exec(`
  INSERT INTO identities (provider, subject, user_id, email, created_at)
  SELECT 'google', u.google_sub, u.id, u.email, u.created_at FROM users u
  WHERE u.google_sub IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM identities i WHERE i.provider = 'google' AND i.subject = u.google_sub)`);

if (db.engine === 'postgres') {
  // Supabase publie toute table du schéma public par son API. La sécurité
  // par ligne, sans aucune règle, ferme cet accès : seul ce serveur,
  // connecté en propriétaire, lit et écrit.
  for (const table of ['meta', 'users', 'identities', 'sessions', 'pins', 'dailies', 'daily_pins', 'progress', 'guesses', 'results', 'events',
    'dive_days', 'dive_steps', 'dive_runs', 'dive_guesses']) {
    await db.exec(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
  }
}

export const now = () => new Date().toISOString();

// Exécute fn dans une transaction. Les transactions passent une par une sur
// les deux moteurs : aucune autre écriture ne s'intercale.
export const tx = (fn) => db.tx(fn);

const getMetaStmt = db.prepare('SELECT value FROM meta WHERE key = ?');
const setMetaStmt = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

export const getMeta = async (key) => (await getMetaStmt.get(key))?.value ?? null;
export const setMeta = (key, value) => setMetaStmt.run(key, String(value));

// Graine secrète du tirage quotidien, créée au premier démarrage. Sans elle,
// quiconque lit le catalogue pourrait calculer les pins de demain. Lue une
// fois au chargement : le tirage la consulte ensuite sans attendre la base.
const seed = await tx(async () => {
  const known = await getMeta('daily_seed');
  if (known) return known;
  const fresh = randomBytes(16).toString('hex');
  await setMeta('daily_seed', fresh);
  return fresh;
});
export const dailySeed = () => seed;

const capitalize = (text) => (text ? text.charAt(0).toLocaleUpperCase('fr') + text.slice(1) : text);

// Ligne sous le nom du lieu : sa région ou son État, puis son pays.
// "Californie, États-Unis", "Oblast de Kostroma, Russie", ou le pays seul.
export const subtitleOf = (pin) => capitalize([pin.region, pin.subtitle].filter(Boolean).join(', ')) || null;

// Charge catalog/catalog.json dans la table pins. Rejoué seulement quand le
// fichier change de version, et sans toucher aux pins perso.
export async function seedCatalog() {
  const catalog = JSON.parse(readFileSync(join(ROOT, 'catalog', 'catalog.json'), 'utf8'));
  // Ovales des lieux étendus, produits par scripts/build-zones.mjs.
  const zonesPath = join(ROOT, 'catalog', 'zones.json');
  const zoneFile = existsSync(zonesPath) ? JSON.parse(readFileSync(zonesPath, 'utf8')) : { built_at: 'aucun', zones: {} };
  // Contours réels, produits par scripts/build-shapes.mjs. Un lieu qui en a
  // un est noté et tracé d'après lui, l'ovale ne sert plus que de repli.
  const shapesPath = join(ROOT, 'catalog', 'shapes.json');
  const shapeFile = existsSync(shapesPath) ? JSON.parse(readFileSync(shapesPath, 'utf8')) : { built_at: 'aucun', shapes: {} };
  // Court texte sur chaque lieu, produit par scripts/build-texts.mjs : le
  // début de son article Wikipédia, montré une fois la réponse donnée.
  const textsPath = join(ROOT, 'catalog', 'texts.json');
  const textFile = existsSync(textsPath) ? JSON.parse(readFileSync(textsPath, 'utf8')) : { built_at: 'aucun', texts: {} };
  // Les pays du monde, produits par scripts/build-countries.mjs : leurs
  // lieux, leurs contours et leurs textes dans un seul fichier. Un pays déjà
  // présent dans catalog.json (pays insulaire, cité-État) garde sa fiche.
  const countriesPath = join(ROOT, 'catalog', 'countries.json');
  const countryFile = existsSync(countriesPath)
    ? JSON.parse(readFileSync(countriesPath, 'utf8'))
    : { built_at: 'aucun', pins: [], zones: {}, shapes: {}, texts: {} };
  const version = `${catalog.built_at}:${catalog.pins.length}:${zoneFile.built_at}:${shapeFile.built_at}:${textFile.built_at}:${countryFile.built_at}:z${ZONE_RULES}:d${DRAW_RULES}`;
  if ((await getMeta('catalog_version')) === version) return 0;
  const listed = new Set(catalog.pins.map((pin) => pin.ext_id));
  const allPins = [...catalog.pins, ...countryFile.pins.filter((pin) => !listed.has(pin.ext_id))];
  const zoneOfId = { ...countryFile.zones, ...zoneFile.zones };
  const shapeOfId = { ...countryFile.shapes, ...shapeFile.shapes };
  const textOfId = { ...countryFile.texts, ...textFile.texts };

  // Les lieux partent par paquets de 100 lignes : 46 instructions au lieu de
  // 4 500. Sur une base distante, chaque instruction coûte un aller-retour.
  const COLUMNS = 16;
  const upsertRows = (count) => db.prepare(`
    INSERT INTO pins (source, ext_id, title, subtitle, category, lat, lng, difficulty,
                      tolerance_km, scale_km, zone_a_km, zone_b_km, zone_rot_deg, zone_poly,
                      blurb, wiki_page, created_at, active)
    VALUES ${Array(count).fill(`('catalog', ${Array(COLUMNS).fill('?').join(', ')}, 1)`).join(', ')}
    ON CONFLICT(ext_id) DO UPDATE SET
      title = excluded.title, subtitle = excluded.subtitle, category = excluded.category,
      lat = excluded.lat, lng = excluded.lng, difficulty = excluded.difficulty,
      tolerance_km = excluded.tolerance_km, scale_km = excluded.scale_km,
      zone_a_km = excluded.zone_a_km, zone_b_km = excluded.zone_b_km, zone_rot_deg = excluded.zone_rot_deg,
      zone_poly = excluded.zone_poly, blurb = excluded.blurb, wiki_page = excluded.wiki_page,
      active = 1
  `);
  // Un lieu sans niveau reste dans le fichier mais ne se joue pas.
  const playable = allPins.filter((pin) => CATEGORIES[pin.category] && tierOf(pin) !== null);
  const rows = [];
  const upsert = { run: (...values) => rows.push(values) };
  {
    const stamp = now();
    for (const pin of playable) {
      const category = CATEGORIES[pin.category];
      const scale = category.scale ?? PRECISIONS.monde.scale;
      const zone = zoneOfId[pin.ext_id];
      const info = textOfId[pin.ext_id];
      if (zone) {
        // Lieu étendu au contour connu : la cible devient le centre de son
        // ovale, et la tolérance son petit demi-axe.
        const shape = shapeOfId[pin.ext_id];
        // Avec un contour réel, la cible doit tomber sur le lieu lui-même.
        const target = shape ? anchorInside(shape, zone.lat, zone.lng) : zone;
        upsert.run(
          pin.ext_id, capitalize(pin.title), subtitleOf(pin), pin.category, target.lat, target.lng,
          tierOf(pin), zone.b, scale, zone.a, zone.b, zone.rot,
          shape ? JSON.stringify(shape) : null, info?.text ?? null, info?.page ?? null, stamp,
        );
        continue;
      }
      // Sinon un cercle : celui du type, ou un cercle de même surface que
      // le lieu quand Wikidata la connaît.
      const sized = pin.side ? Math.min(MAX_CIRCLE_KM, Math.round(pin.side * EQUAL_AREA_RADIUS)) : 0;
      upsert.run(
        pin.ext_id, capitalize(pin.title), subtitleOf(pin), pin.category, pin.lat, pin.lng,
        tierOf(pin), Math.max(category.tolerance, sized), scale, null, null, null, null,
        info?.text ?? null, info?.page ?? null, stamp,
      );
    }
  }

  const BATCH = 100;
  const full = upsertRows(BATCH);
  await tx(async () => {
    // Un lieu sorti du catalogue n'est plus tiré, mais reste en base pour
    // les parties où il a déjà servi : tout est désactivé, puis chaque lieu
    // jouable se réactive en se rechargeant.
    await db.prepare("UPDATE pins SET active = 0 WHERE source = 'catalog'").run();
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      await (chunk.length === BATCH ? full : upsertRows(chunk.length)).run(...chunk.flat());
    }
    await setMeta('catalog_version', version);
  });
  return playable.length;
}
