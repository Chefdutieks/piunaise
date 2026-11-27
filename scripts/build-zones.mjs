// Calcule, pour chaque lieu étendu du catalogue (lac, île, parc, massif,
// site naturel), un ovale orienté qui suit sa forme. Le contour vient
// d'OpenStreetMap, retrouvé par l'identifiant Wikidata du lieu.
//
//   node scripts/build-zones.mjs            ne traite que les lieux nouveaux
//   node scripts/build-zones.mjs --retry    retente aussi les lieux sans contour
//
// Résultat dans catalog/zones.json. Le jeu ne contacte jamais OpenStreetMap
// pour ces contours : il lit ce fichier.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = join(ROOT, 'catalog', 'catalog.json');
const OUT = join(ROOT, 'catalog', 'zones.json');
const ENDPOINT = 'https://overpass-api.de/api/interpreter';
const USER_AGENT = 'punaise-catalog-builder/1.0 (hobby geography game)';
const BATCH = 110;

// Demi-axe minimal par type, en km : en dessous, la zone serait impossible
// à viser sur une carte du monde.
const FLOOR_KM = { lac: 15, ile: 15, pays: 20, parc: 20, nature: 20, vallee: 20, massif: 30 };
// L'ovale inscrit dans le rectangle englobant laisse les coins dehors :
// cette marge en rattrape une partie.
const MARGIN = 1.08;
const MAX_AXIS_KM = 900;

const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;

// ---- Géométrie plane -----------------------------------------------------

function convexHull(points) {
  const pts = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(pts), ...half(pts.reverse())];
}

// Plus petit rectangle orienté contenant l'enveloppe convexe. Un de ses
// côtés est toujours aligné sur une arête de l'enveloppe : on les essaie toutes.
function minAreaRect(hull) {
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const [x1, y1] = hull[i];
    const [x2, y2] = hull[(i + 1) % hull.length];
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (len < 1e-9) continue;
    const ux = (x2 - x1) / len;
    const uy = (y2 - y1) / len;
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy;
      const v = -x * uy + y * ux;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const area = (uMax - uMin) * (vMax - vMin);
    if (!best || area < best.area) best = { area, ux, uy, uMin, uMax, vMin, vMax };
  }
  return best;
}

// ---- D'un nuage de points à un ovale --------------------------------------

// OpenStreetMap peut porter plusieurs objets pour un même lieu : les deux
// moitiés d'un lac frontalier, mais aussi un objet sans rapport étiqueté par
// erreur. On part du plus grand et on ne lui ajoute que ceux qui le touchent.
function mainPoints(pin, groups) {
  // Ramène les longitudes autour de celle du lieu : une île à cheval sur
  // le 180e méridien ne doit pas s'étaler sur toute la carte.
  const near = (lng) => {
    let l = lng;
    while (l - pin.lng > 180) l -= 360;
    while (l - pin.lng < -180) l += 360;
    return l;
  };
  const boxes = groups
    .map((group) => group.map(([lng, lat]) => [near(lng), lat]))
    .filter((points) => points.length >= 3)
    .map((points) => {
      const lngs = points.map((p) => p[0]);
      const lats = points.map((p) => p[1]);
      const box = { w: Math.min(...lngs), e: Math.max(...lngs), s: Math.min(...lats), n: Math.max(...lats) };
      return { points, box, size: (box.e - box.w) * (box.n - box.s) };
    })
    .sort((p, q) => q.size - p.size);
  if (boxes.length === 0) return [];
  const { box } = boxes[0];
  const padLng = (box.e - box.w) * 0.25;
  const padLat = (box.n - box.s) * 0.25;
  return boxes
    .filter(({ box: b }) => {
      const lng = (b.w + b.e) / 2;
      const lat = (b.s + b.n) / 2;
      return lng >= box.w - padLng && lng <= box.e + padLng && lat >= box.s - padLat && lat <= box.n + padLat;
    })
    .flatMap((b) => b.points);
}

function ellipseFor(pin, groups) {
  const pts = mainPoints(pin, groups);
  if (pts.length < 3) return null;
  const lats = pts.map((p) => p[1]);
  const lngs = pts.map((p) => p[0]);
  const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
  const lng0 = (Math.min(...lngs) + Math.max(...lngs)) / 2;
  const kx = KM_PER_DEG_LNG * Math.cos((lat0 * Math.PI) / 180);

  // Projection locale en km, suffisante à l'échelle d'un lac ou d'une île.
  const hull = convexHull(pts.map(([lng, lat]) => [(lng - lng0) * kx, (lat - lat0) * KM_PER_DEG_LAT]));
  if (hull.length < 3) return null;
  const rect = minAreaRect(hull);
  if (!rect) return null;

  let half = [(rect.uMax - rect.uMin) / 2, (rect.vMax - rect.vMin) / 2];
  let angle = Math.atan2(rect.uy, rect.ux);
  if (half[1] > half[0]) {
    half = [half[1], half[0]];
    angle += Math.PI / 2;
  }
  const uc = (rect.uMin + rect.uMax) / 2;
  const vc = (rect.vMin + rect.vMax) / 2;
  const cx = uc * rect.ux - vc * rect.uy;
  const cy = uc * rect.uy + vc * rect.ux;

  const floor = FLOOR_KM[pin.category] ?? 20;
  const a = Math.min(MAX_AXIS_KM, Math.max(floor, half[0] * MARGIN));
  const b = Math.min(MAX_AXIS_KM, Math.max(floor, half[1] * MARGIN));
  const lat = lat0 + cy / KM_PER_DEG_LAT;
  const lng = lng0 + cx / kx;

  // Garde-fous : un objet OpenStreetMap mal étiqueté peut porter le même
  // identifiant Wikidata à l'autre bout du monde.
  const offKm = Math.hypot((pin.lng - lng) * kx, (pin.lat - lat) * KM_PER_DEG_LAT);
  if (offKm > Math.max(150, a * 1.5)) return null;
  if (pin.side) {
    const ratio = (Math.PI * a * b) / (pin.side * pin.side);
    if (ratio > 12 || ratio < 0.08) return null;
  }

  return {
    lat: Number(lat.toFixed(4)),
    lng: Number((((lng + 540) % 360) - 180).toFixed(4)),
    a: Math.round(a),
    b: Math.round(b),
    // Angle du grand axe en degrés, 0 = est-ouest, compté vers le nord.
    rot: Math.round(((angle * 180) / Math.PI + 360) % 180),
  };
}

function coordsOf(geometry, out = []) {
  const walk = (node) => {
    if (typeof node[0] === 'number') out.push(node);
    else node.forEach(walk);
  };
  if (geometry?.coordinates) walk(geometry.coordinates);
  return out;
}

// ---- OpenStreetMap ---------------------------------------------------------

// Une seule requête par lot : Overpass parcourt les objets étiquetés
// wikidata et renvoie l'enveloppe convexe de chacun, bien plus légère que
// le contour complet.
async function fetchHulls(ids) {
  const query = `[out:json][timeout:240];
    wr["wikidata"~"^(${ids.join('|')})$"];
    convert shape ::id=id(),wikidata=t["wikidata"],::geom=hull(geom());
    out geom;`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: query }),
    });
    if (res.ok) {
      const byId = new Map();
      for (const element of (await res.json()).elements ?? []) {
        const id = element.tags?.wikidata;
        if (!id) continue;
        // Un tableau de points par objet OpenStreetMap, pour les trier ensuite.
        if (!byId.has(id)) byId.set(id, []);
        byId.get(id).push(coordsOf(element.geometry));
      }
      return byId;
    }
    if (attempt >= 3) throw new Error(`Overpass a répondu ${res.status}`);
    await new Promise((r) => setTimeout(r, 20000 * attempt));
  }
}

async function main() {
  const retry = process.argv.includes('--retry');
  const pins = JSON.parse(await readFile(CATALOG, 'utf8')).pins.filter((p) => p.category in FLOOR_KM);
  const zones = await readFile(OUT, 'utf8').then((text) => JSON.parse(text).zones, () => ({}));
  const todo = pins.filter((p) => !(p.ext_id in zones) || (retry && zones[p.ext_id] === null));
  console.log(`${pins.length} lieux étendus, ${todo.length} à traiter`);

  const save = () => writeFile(OUT, JSON.stringify({
    source: 'Contours OpenStreetMap (ODbL), réduits à un ovale par lieu',
    built_at: new Date().toISOString().slice(0, 16),
    zones,
  }, null, 1) + '\n');

  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    let hulls;
    try {
      hulls = await fetchHulls(batch.map((p) => p.ext_id));
    } catch (err) {
      console.error(`lot ${i / BATCH + 1} abandonné (${err.message}), à relancer plus tard`);
      continue;
    }
    let found = 0;
    for (const pin of batch) {
      const groups = hulls.get(pin.ext_id);
      // null = pas de contour utilisable : le jeu prendra un cercle.
      zones[pin.ext_id] = groups ? ellipseFor(pin, groups) : null;
      if (zones[pin.ext_id]) found += 1;
    }
    await save();
    console.log(`lot ${i / BATCH + 1} : ${found} ovales sur ${batch.length}`);
    await new Promise((r) => setTimeout(r, 3000));
  }

  const done = pins.filter((p) => zones[p.ext_id]).length;
  console.log(`total : ${done} lieux avec ovale sur ${pins.length} -> ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
