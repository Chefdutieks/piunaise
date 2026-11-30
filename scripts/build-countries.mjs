// Ajoute les pays du monde au catalogue : un lieu par pays, noté sur son
// vrai contour. Cliquer n'importe où dans le pays vaut le score plein.
//
//   node scripts/build-countries.mjs
//
// Les contours et la population viennent de Natural Earth, domaine public,
// à l'échelle 1:50 000 000. Le fichier brut est gardé dans
// data/natural-earth/, hors du dépôt. Wikipédia en français donne le texte
// de chaque pays. Le niveau de chaque pays (connu, moyen, difficile) se
// décide au chargement du catalogue, dans src/db.js.
//
// Liste retenue : les États membres ou observateurs des Nations unies, plus
// le Kosovo et Taïwan. Les pays déjà présents dans catalog/catalog.json
// (pays insulaires, cités-États rangées parmi les capitales) ne sont pas
// repris. Résultat dans catalog/countries.json.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blurbOf, frenchTitles, intros } from './build-texts.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'data', 'natural-earth');
const CATALOG = join(ROOT, 'catalog', 'catalog.json');
const OUT = join(ROOT, 'catalog', 'countries.json');
const BASE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson';

const EARTH_KM = 6371.0088;
const RAD = Math.PI / 180;
const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;

// Territoires que Natural Earth range parmi les pays et que la liste écarte.
const LEFT_OUT = new Set(['Antarctica', 'Somaliland', 'Northern Cyprus', 'Western Sahara']);
// Natural Earth rattache la Palestine à Israël : elle entre ici par son nom.
const ADDED = new Set(['Palestine']);
// Noms que Natural Earth écrit en forme longue.
const SHORT_NAMES = { 'République populaire de Chine': 'Chine' };

// Sous cette surface, un pays est trop petit pour être visé sur une carte du
// monde : il se joue comme un point, avec le cercle de tolérance de son type.
const POINT_BELOW_KM2 = 3000;
// Une partie du pays compte si elle pèse au moins cette part de la plus
// grande, et si elle se trouve à moins de NEAR_KM d'elle. La Corse reste à
// la France, la Guyane non : elle étirerait le cadrage sur tout l'Atlantique.
const MIN_SHARE = 0.004;
const NEAR_KM = 1000;
const MAX_RINGS = 24;
const MAX_POINTS = 480;
// Écart toléré entre le contour allégé et le vrai, en part de la largeur du
// pays : deux pixels quand le pays remplit la carte.
const DETAIL = 0.004;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function natural(name) {
  await mkdir(CACHE, { recursive: true });
  const file = join(CACHE, `${name}.geojson`);
  try {
    await stat(file);
  } catch {
    process.stdout.write(`  téléchargement de ${name}… `);
    const res = await fetch(`${BASE}/${name}.geojson`);
    if (!res.ok) throw new Error(`${name} : réponse ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    await writeFile(file, body);
    console.log(`${(body.length / 1048576).toFixed(1)} Mo`);
  }
  return JSON.parse(await readFile(file, 'utf8'));
}

// ---- Géométrie ---------------------------------------------------------------

// Surface d'un contour sur la sphère, en km².
function ringAreaKm2(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [lng1, lat1] = ring[i];
    const [lng2, lat2] = ring[i + 1];
    sum += (lng2 - lng1) * RAD * (2 + Math.sin(lat1 * RAD) + Math.sin(lat2 * RAD));
  }
  return Math.abs(sum) * EARTH_KM * EARTH_KM / 2;
}

function boxOf(ring) {
  let west = Infinity; let east = -Infinity; let south = Infinity; let north = -Infinity;
  for (const [lng, lat] of ring) {
    if (lng < west) west = lng;
    if (lng > east) east = lng;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  }
  return { west, east, south, north };
}

// Écart en km entre deux rectangles, 0 s'ils se touchent.
function gapKm(a, b) {
  const dLat = Math.max(0, a.south - b.north, b.south - a.north);
  const dLng = Math.max(0, a.west - b.east, b.west - a.east);
  const midLat = (Math.max(a.south, b.south) + Math.min(a.north, b.north)) / 2;
  return Math.hypot(dLat * KM_PER_DEG_LAT, dLng * KM_PER_DEG_LNG * Math.cos(midLat * RAD));
}

// Douglas-Peucker sur un contour en degrés, mesuré à plat en km autour de
// son centre. Renvoie les points gardés, dans leurs coordonnées d'origine.
function simplify(ring, toleranceKm) {
  if (ring.length < 5) return ring;
  const box = boxOf(ring);
  const kx = KM_PER_DEG_LNG * Math.cos(((box.south + box.north) / 2) * RAD);
  const flat = ring.map(([lng, lat]) => [lng * kx, lat * KM_PER_DEG_LAT]);
  const keep = new Uint8Array(ring.length);
  keep[0] = 1;
  keep[ring.length - 1] = 1;
  const stack = [[0, ring.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    const [ax, ay] = flat[first];
    const [bx, by] = flat[last];
    const dx = bx - ax;
    const dy = by - ay;
    const length2 = dx * dx + dy * dy;
    let worst = 0;
    let index = -1;
    for (let i = first + 1; i < last; i++) {
      const [px, py] = flat[i];
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2));
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > worst) {
        worst = d;
        index = i;
      }
    }
    if (index !== -1 && worst > toleranceKm) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  return ring.filter((_, i) => keep[i]);
}

// Contour de jeu d'un pays : ses parties principales, allégées, la plus
// grande en premier. Une partie coupée par l'antiméridien (la Tchoukotka,
// à l'est de 180°) est ramenée du côté de la plus grande, pour que le pays
// tienne d'un seul tenant sur la carte.
function shapeOf(geometry) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const parts = polygons
    .map((polygon) => ({ ring: polygon[0], area: ringAreaKm2(polygon[0]) }))
    .sort((a, b) => b.area - a.area);
  const main = parts[0];
  const mainBox = boxOf(main.ring);
  const mainLng = (mainBox.west + mainBox.east) / 2;
  const kept = [];
  for (const part of parts) {
    const box = boxOf(part.ring);
    const turn = Math.round((mainLng - (box.west + box.east) / 2) / 360) * 360;
    const ring = turn ? part.ring.map(([lng, lat]) => [lng + turn, lat]) : part.ring;
    if (part !== main && (part.area < main.area * MIN_SHARE || gapKm(mainBox, boxOf(ring)) > NEAR_KM)) continue;
    kept.push({ ring, area: part.area });
    if (kept.length === MAX_RINGS) break;
  }
  const area = kept.reduce((sum, part) => sum + part.area, 0);
  let tolerance = Math.max(0.8, DETAIL * Math.sqrt(area));
  let rings;
  for (;;) {
    rings = kept.map((part) => simplify(part.ring, tolerance)).filter((ring) => ring.length >= 4);
    if (rings.reduce((sum, ring) => sum + ring.length, 0) <= MAX_POINTS) break;
    tolerance *= 1.3;
  }
  return {
    area: Math.round(parts.reduce((sum, part) => sum + part.area, 0)),
    rings: rings.map((ring) => ring.map(([lng, lat]) => [Number(lng.toFixed(3)), Number(lat.toFixed(3))])),
  };
}

// ---- Textes ------------------------------------------------------------------

// L'article d'un pays commence par son nom officiel, ses noms dans d'autres
// langues et leur prononciation : "La Suède — en forme longue le royaume de
// Suède (Konungariket Sverige /ˈkːnɵŋaˌriːkɛt/) — est un pays". Le joueur
// veut la suite. Cette fonction retire ces parenthèses avant que blurbOf ne
// garde deux ou trois phrases.
export function countryIntro(extract) {
  let text = extract.replace(/\s+/g, ' ').trim();
  // Parenthèses, jusqu'à trois niveaux d'imbrication.
  for (let depth = 0; depth < 3; depth++) text = text.replace(/\s*\([^()]*\)/g, '');
  // Parenthèse jamais refermée avant le verbe : "L'Algérie (arabe : ... est un pays".
  text = text.replace(/\s*\([^()]*?(?=\s(?:est|sont)\s)/, '');
  // Prononciation entre barres, puis translittération après une barre.
  text = text.replace(/\s*\/[^/]{2,80}\/\s*/g, ' ').replace(/\s\/\s[^,.;]{2,70}(?=[,.;])/g, '');
  // Noms en écriture non latine restés hors parenthèses, avec l'annonce de
  // leur langue : ", en ourdou : اسلامی جمہوریۂ پاکستان, est".
  text = text.replace(/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]+/gu, '')
    .replace(/,\s*en [\p{L} ]{3,20}:\s*(?=,)/gu, '')
    .replace(/\s(?:et|ou)\s*(?=,)/g, '');
  // Reste de fiche avant la première phrase ("République tchèque Česká
  // republika La Tchéquie en Europe. La Tchéquie, en forme longue...") : le
  // texte commence au dernier article en capitale qui précède le verbe.
  const verb = text.search(/\s(?:est|sont)\s(?:un|une|le|la|l['’]|situé)/);
  if (verb > 0) {
    const starts = [...text.slice(0, verb).matchAll(/(?:^|\s)(L['’]|La |Le |Les )(?=\p{Lu})/gu)];
    const last = starts.at(-1);
    if (last && last.index > 0) text = text.slice(last.index).trim();
  }
  return text.replace(/\s+([,.;])/g, '$1').replace(/,\s*,/g, ',').replace(/\s{2,}/g, ' ').trim();
}

// ---- Assemblage --------------------------------------------------------------

async function main() {
  const world = await natural('ne_50m_admin_0_countries');
  const known = new Set(JSON.parse(await readFile(CATALOG, 'utf8')).pins.map((pin) => pin.ext_id));
  const countries = world.features
    .map((feature) => ({ ...feature.properties, geometry: feature.geometry }))
    .filter((c) => (c.ADMIN === c.SOVEREIGNT || ADDED.has(c.ADMIN)) && !LEFT_OUT.has(c.ADMIN))
    .filter((c) => /^Q\d+$/.test(c.WIKIDATAID ?? '') && !known.has(c.WIKIDATAID));
  console.log(`${countries.length} pays à ajouter`);

  const ids = countries.map((c) => c.WIKIDATAID);
  const titles = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    for (const [id, title] of await frenchTitles(ids.slice(i, i + 100))) titles.set(id, title);
    await pause(500);
  }
  const pages = [...new Set(titles.values())];
  const extracts = await intros(pages);
  console.log(`${titles.size} pages Wikipédia, ${extracts.size} introductions`);

  const pins = [];
  const zones = {};
  const shapes = {};
  const texts = {};
  for (const c of countries) {
    const id = c.WIKIDATAID;
    const { area, rings } = shapeOf(c.geometry);
    const name = SHORT_NAMES[c.NAME_FR] ?? c.NAME_FR;
    pins.push({
      ext_id: id, category: 'etat', title: name, subtitle: null,
      lat: Number(c.LABEL_Y.toFixed(4)), lng: Number(c.LABEL_X.toFixed(4)),
      pop: Math.round(c.POP_EST), area,
    });
    if (area >= POINT_BELOW_KM2) {
      const box = boxOf(rings[0]);
      const midLat = (box.south + box.north) / 2;
      shapes[id] = rings;
      // L'ovale n'est qu'un repli : le contour ci-dessus note et se trace.
      // Comme pour les autres lieux, a est le grand demi-axe et rot son
      // angle : 0 pour un pays plus large que haut, 90 pour un pays en hauteur.
      const halfWide = ((box.east - box.west) / 2) * KM_PER_DEG_LNG * Math.cos(midLat * RAD);
      const halfTall = ((box.north - box.south) / 2) * KM_PER_DEG_LAT;
      zones[id] = {
        lat: Number(c.LABEL_Y.toFixed(4)), lng: Number(c.LABEL_X.toFixed(4)),
        a: Math.round(Math.max(halfWide, halfTall)),
        b: Math.round(Math.min(halfWide, halfTall)),
        rot: halfWide >= halfTall ? 0 : 90,
      };
    }
    const title = titles.get(id);
    const blurb = title && extracts.has(title) ? blurbOf(countryIntro(extracts.get(title))) : null;
    if (blurb) texts[id] = { text: blurb, page: title };
  }
  pins.sort((a, b) => a.title.localeCompare(b.title, 'fr'));

  await writeFile(OUT, JSON.stringify({
    source: 'Natural Earth (domaine public) pour les contours et la population, Wikipédia en français (CC BY-SA 4.0) pour les textes, relevés via DBpedia',
    built_at: new Date().toISOString().slice(0, 16),
    pins, zones, shapes, texts,
  }) + '\n');
  const points = Object.values(shapes).reduce((sum, rings) => sum + rings.reduce((n, ring) => n + ring.length, 0), 0);
  console.log(`${pins.length} pays, ${Object.keys(shapes).length} contours (${points} points), ${Object.keys(texts).length} textes -> ${OUT}`);
}

// Le script ne tourne que lancé directement : les tests importent countryIntro.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
