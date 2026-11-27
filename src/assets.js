// Adresses des fichiers de la page. Chaque fichier local cité par une page
// HTML reçoit un paramètre ?v=<empreinte de son contenu>.
//
// Pourquoi : Cloudflare remplace l'en-tête "no-cache" des scripts et des
// feuilles de style par une durée de 4 heures. Après une mise à jour, un
// joueur déjà venu gardait donc l'ancien app.js avec la nouvelle page. Avec
// l'empreinte dans l'adresse, un fichier modifié change d'adresse : aucun
// cache, ni celui du navigateur ni celui de Cloudflare, ne peut le confondre
// avec l'ancien. La page HTML elle-même n'est jamais gardée en cache.

const LOCAL_ASSET = /\b(href|src)="(\/[^"?#]+\.(?:js|css|svg))"/g;

// stampOf(chemin) renvoie l'empreinte du fichier, ou null s'il est introuvable.
// Un chemin introuvable reste tel quel.
export async function stampAssets(html, stampOf) {
  const paths = [...new Set([...html.matchAll(LOCAL_ASSET)].map((match) => match[2]))];
  const stamps = new Map(await Promise.all(paths.map(async (path) => [path, await stampOf(path)])));
  return html.replace(LOCAL_ASSET, (whole, attribute, path) => (stamps.get(path) ? `${attribute}="${path}?v=${stamps.get(path)}"` : whole));
}
