// Géométrie des contours réels : un lieu étendu est une liste d'anneaux
// [lng, lat]. Les distances au bord se cherchent à plat, en km autour du
// point étudié, puis se mesurent sur la sphère.

const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG = 111.32;
const RAD = Math.PI / 180;

const wrap = (deg) => ((deg + 540) % 360) - 180;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLng = (lng2 - lng1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Point du contour le plus proche d'une position, et sa distance en km.
// km vaut 0 quand la position tombe dans un anneau : le point rendu est
// alors la position elle-même.
export function nearestOnRings(rings, lat, lng) {
  const kx = KM_PER_DEG_LNG * Math.cos(lat * RAD);
  let nearest = Infinity;
  let at = [0, 0];
  for (const ring of rings) {
    // L'anneau est déroulé d'un seul tenant à partir de son premier point :
    // un pays qui dépasse 180° (la Russie) garde ainsi un contour continu.
    const xs = [ring[0][0]];
    for (let i = 1; i < ring.length; i++) xs.push(xs[i - 1] + wrap(ring[i][0] - ring[i - 1][0]));
    let west = Infinity;
    let east = -Infinity;
    for (const x of xs) {
      if (x < west) west = x;
      if (x > east) east = x;
    }
    // La position est ramenée sur la copie du monde où se trouve l'anneau.
    // Sans cela, un point situé de l'autre côté du globe à la même latitude
    // pourrait compter comme intérieur.
    let x0 = xs[0] + wrap(lng - xs[0]);
    while (x0 < west) x0 += 360;
    while (x0 > east) x0 -= 360;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const ay = ring[i][1];
      const by = ring[j][1];
      // Lancer de rayon vers l'est : un nombre impair de bords croisés veut
      // dire que le point est dans l'anneau.
      if (x0 >= west && (ay > lat) !== (by > lat) && xs[i] + ((lat - ay) * (xs[j] - xs[i])) / (by - ay) > x0) inside = !inside;
      // Distance au bord, à plat. Chaque bord est posé sur la copie du monde
      // la plus proche de la position.
      const ax = wrap(ring[i][0] - lng) * kx;
      const aKm = (ay - lat) * KM_PER_DEG_LAT;
      const dx = (xs[j] - xs[i]) * kx;
      const dy = (by - ay) * KM_PER_DEG_LAT;
      const length2 = dx * dx + dy * dy;
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + aKm * dy) / length2));
      const px = ax + t * dx;
      const py = aKm + t * dy;
      const d = Math.hypot(px, py);
      if (d < nearest) {
        nearest = d;
        at = [px, py];
      }
    }
    if (inside) return { km: 0, lat, lng };
  }
  const edgeLat = lat + at[1] / KM_PER_DEG_LAT;
  const edgeLng = wrap(lng + at[0] / kx);
  return { km: haversineKm(lat, lng, edgeLat, edgeLng), lat: edgeLat, lng: edgeLng };
}

// Distance en km d'un point au contour, 0 s'il tombe dans un anneau.
export const outsideRingsKm = (rings, lat, lng) => nearestOnRings(rings, lat, lng).km;

// Point de visée d'un contour : le centre proposé s'il est dedans, sinon le
// milieu de la plus large traversée du premier anneau à la latitude de son
// centre. Le centre de l'ovale d'un lac en croissant tombe sur la rive : la
// cible doit rester sur le lac.
export function anchorInside(rings, lat, lng) {
  if (outsideRingsKm(rings, lat, lng) === 0) return { lat, lng };
  const ring = rings[0];
  const lats = ring.map((p) => p[1]);
  const midLat = (Math.min(...lats) + Math.max(...lats)) / 2;
  const crossings = [];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[j];
    if ((ay > midLat) !== (by > midLat)) crossings.push(ax + ((midLat - ay) * (bx - ax)) / (by - ay));
  }
  crossings.sort((a, b) => a - b);
  let best = null;
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    const width = crossings[i + 1] - crossings[i];
    if (!best || width > best.width) best = { width, lng: (crossings[i] + crossings[i + 1]) / 2 };
  }
  return best ? { lat: Number(midLat.toFixed(4)), lng: Number(best.lng.toFixed(4)) } : { lat, lng };
}
