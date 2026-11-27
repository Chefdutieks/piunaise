// Copie quotidienne de la base dans data/backups. VACUUM INTO écrit une base
// complète et cohérente même pendant qu'un joueur répond. Les copies de plus
// de KEEP jours sont retirées.

import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { db } from './db.js';
import { todayStr } from './game.js';

const KEEP = 14;
const NAME = /^punaise-\d{4}-\d{2}-\d{2}\.db$/;

export const backupDir = join(config.dataDir, 'backups');

// Fait la copie du jour si elle manque. Renvoie son chemin, ou null si elle
// existait déjà. VACUUM INTO n'existe que pour SQLite : avec un autre moteur,
// rien n'est fait et la fonction renvoie null.
export async function backupToday(date = todayStr()) {
  if (db.engine !== 'sqlite') return null;
  mkdirSync(backupDir, { recursive: true });
  const file = join(backupDir, `punaise-${date}.db`);
  if (existsSync(file)) return null;
  // Le chemin vient de la configuration et d'une date : aucune saisie de
  // joueur n'entre dans cette commande.
  await db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  const old = readdirSync(backupDir).filter((name) => NAME.test(name)).sort().slice(0, -KEEP);
  for (const name of old) unlinkSync(join(backupDir, name));
  return file;
}

// Une copie au démarrage, puis une vérification par heure : la copie du jour
// est faite dans l'heure qui suit minuit.
export async function scheduleBackups(log = console.log) {
  if (db.engine !== 'sqlite') {
    log(`sauvegarde : laissée à l'hébergeur de la base (${db.engine})`);
    return;
  }
  const run = async () => {
    try {
      const file = await backupToday();
      if (file) log(`sauvegarde : ${file}`);
    } catch (err) {
      console.error(`sauvegarde impossible : ${err.message}`);
    }
  };
  await run();
  setInterval(run, 3600e3).unref();
}
