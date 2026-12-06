// Fills a database with fake installs to preview the dashboard:
//   DATA_DIR=./demo-data ADMIN_PASSWORD=demo-password bun scripts/seed-demo.ts && DATA_DIR=./demo-data ADMIN_PASSWORD=demo-password bun start
import { config } from '../src/config';
import { migrate, openDatabase, transaction } from '../src/db';
import { modules } from '../src/modules';
import { addDays, dayInZone } from '../src/modules/analytics/util';

const db = openDatabase(config.dataDir);
migrate(db, modules);
const today = dayInZone(Date.now(), config.timeZone);
const versions = ['1.0.0', '1.1.0', '1.2.0', '1.2.1'];
const insInstall = db.query(
  'INSERT OR REPLACE INTO installs (id, first_day, last_day, last_seen, app_version, build, platform, os_version) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)',
);
const insActivity = db.query(
  'INSERT OR REPLACE INTO activity (day, install_id, app_version, platform) VALUES (?, ?, ?, ?)',
);

transaction(db, () => {
  for (let i = 0; i < 600; i++) {
    const id = crypto.randomUUID();
    const first = Math.floor(Math.random() ** 0.7 * 120); // days ago
    const platform = Math.random() < 0.62 ? 'ios' : 'android';
    const engagement = Math.random();
    let last = first;
    for (let ago = first; ago >= 0; ago--) {
      if (Math.random() > engagement * (new Date(addDays(today, -ago)).getUTCDay() % 6 === 0 ? 0.35 : 0.9)) continue;
      const v =
        versions[Math.min(versions.length - 1, Math.max(0, Math.floor((120 - ago) / 30 + Math.random() - 0.5)))]!;
      insActivity.run(addDays(today, -ago), id, v, platform);
      last = ago;
    }
    const latest = Math.min(versions.length - 1, Math.floor((120 - last) / 30));
    const lag = (Math.random() < 0.35 ? 1 : 0) + (Math.random() < 0.12 ? 1 : 0); // not everyone updates
    const lastVersion = versions[Math.max(0, latest - lag)]!;
    insInstall.run(id, addDays(today, -first), addDays(today, -last), Date.now(), lastVersion, platform);
  }
});
console.log(`Seeded ${config.dataDir}`);
