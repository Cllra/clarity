const { Router } = require('express');
const axios = require('axios');

const LIFESKILLS = [
  'gathering','fishing','hunting','cooking','alchemy',
  'processing','training','trading','farming','sailing','barter'
];

const RANK_OFFSETS = {
  beginner: 0, apprentice: 10, skilled: 20, professional: 30,
  artisan: 40, master: 50, guru: 80
};

function specLevelToNumber(s) {
  if (!s) return 0;
  const parts = s.toLowerCase().split(' ');
  return (RANK_OFFSETS[parts[0]] ?? 0) + (parseInt(parts[1]) || 0);
}

function snapshotChanged(prev, curr) {
  if (!prev) return true;
  if (prev.life_fame !== curr.life_fame) return true;
  if (prev.contribution_points !== curr.contribution_points) return true;
  if (prev.energy !== curr.energy) return true;
  for (const s of LIFESKILLS) {
    if (prev[`spec_${s}`] !== curr[`spec_${s}`]) return true;
  }
  return false;
}

const REGION_EMOJI = {
  EU: '🇪🇺', NA: '🇺🇸', SA: '🇧🇷', KR: '🇰🇷',
  JP: '🇯🇵', RU: '🇷🇺', TR: '🇹🇷', TW: '🇹🇼', ASIA: '🌏'
};

module.exports = function createGlobalRouter({ db, BDO_API, ADMIN_TOKEN }) {

  // ── Schema-Migration: alte tracked_players (profile_target PRIMARY KEY) ersetzen
  {
    const cols = db.prepare("PRAGMA table_info(tracked_players)").all();
    const isOldSchema = cols.length > 0 && !cols.find(c => c.name === 'id');
    if (isOldSchema) {
      console.log('[global] Migriere tracked_players zu namensbasiertem Schema (alte Einträge gelöscht)');
      db.exec('DROP TABLE tracked_players');
    }
  }

  // ── Tabellen anlegen ──────────────────────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracked_players (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_target TEXT UNIQUE,
      family_name    TEXT,
      region         TEXT,
      last_scraped   TEXT,
      last_change    TEXT,
      scrape_tier    TEXT DEFAULT 'daily',
      active         INTEGER DEFAULT 1,
      added_on       TEXT,
      source         TEXT DEFAULT 'search'
    );

    CREATE TABLE IF NOT EXISTS global_snapshots (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      date                TEXT NOT NULL,
      profile_target      TEXT NOT NULL,
      family_name         TEXT,
      region              TEXT,
      life_fame           INTEGER DEFAULT 0,
      contribution_points INTEGER DEFAULT 0,
      energy              INTEGER DEFAULT 0,
      ${LIFESKILLS.map(s => `spec_${s} TEXT DEFAULT ''`).join(',\n      ')},
      UNIQUE(date, profile_target)
    );

    CREATE INDEX IF NOT EXISTS idx_gs_date ON global_snapshots(date);
    CREATE INDEX IF NOT EXISTS idx_gs_pt   ON global_snapshots(profile_target);
  `);

  // Fehlversuche in Folge je Spieler. Erst ab MAX_FAILS wird deaktiviert: der
  // Scrape schafft nicht alle Spieler pro Tag, ein einzelner Fehlversuch (Rate
  // Limit, Timeout) darf niemanden dauerhaft aus der Weltliste werfen.
  if (!db.prepare('PRAGMA table_info(tracked_players)').all().some(c => c.name === 'fail_count')) {
    db.exec('ALTER TABLE tracked_players ADD COLUMN fail_count INTEGER DEFAULT 0');
  }
  const MAX_FAILS = 5;

  const router = Router();

  // ── Hilfsfunktionen ───────────────────────────────────────────────────────────

  function getClarityMembers() {
    const row = db.prepare('SELECT MAX(date) as d FROM snapshots').get();
    if (!row?.d) return new Set();
    return new Set(
      db.prepare('SELECT family_name FROM snapshots WHERE date = ?').all(row.d).map(r => r.family_name)
    );
  }

  function getComparisonDates(latestDate) {
    const sevenAgo  = new Date(new Date(latestDate).getTime() - 7 * 86400000).toISOString().split('T')[0];
    const monthStart = latestDate.substring(0, 7) + '-01';

    const d7 = db.prepare(
      `SELECT date FROM global_snapshots WHERE date <= ? AND date < ? GROUP BY date ORDER BY date DESC LIMIT 1`
    ).get(sevenAgo, latestDate)?.date
    ?? db.prepare(
      `SELECT date FROM global_snapshots WHERE date < ? GROUP BY date ORDER BY date ASC LIMIT 1`
    ).get(latestDate)?.date;

    const dm = db.prepare(
      `SELECT date FROM global_snapshots WHERE date <= ? AND date < ? GROUP BY date ORDER BY date DESC LIMIT 1`
    ).get(monthStart, latestDate)?.date
    ?? db.prepare(
      `SELECT date FROM global_snapshots WHERE date < ? GROUP BY date ORDER BY date ASC LIMIT 1`
    ).get(latestDate)?.date;

    return { d7, dm };
  }

  // ── GET /leaderboard/:skill ───────────────────────────────────────────────────
  router.get('/leaderboard/:skill', (req, res) => {
    const skill  = req.params.skill;
    const region = req.query.region || 'all';
    const valid  = ['life_fame', 'contribution_points', 'energy', ...LIFESKILLS];
    if (!valid.includes(skill)) return res.status(400).json({ error: 'Unknown skill' });

    const latestDate = db.prepare('SELECT MAX(date) as d FROM global_snapshots').get()?.d;
    if (!latestDate) return res.json([]);

    const { d7, dm } = getComparisonDates(latestDate);
    const clarityMembers = getClarityMembers();

    const regionSql = region !== 'all' ? 'AND gs.region = ?' : '';
    const regionArg = region !== 'all' ? [region] : [];

    const isNumeric = ['life_fame','contribution_points','energy'].includes(skill);
    const col = isNumeric ? skill : `spec_${skill}`;

    const rows = db.prepare(`
      SELECT gs.profile_target, gs.family_name, gs.region,
             gs.${col}  AS cur,
             p7.${col}  AS v7,
             pm.${col}  AS vm
      FROM global_snapshots gs
      LEFT JOIN global_snapshots p7 ON p7.profile_target = gs.profile_target AND p7.date = ?
      LEFT JOIN global_snapshots pm ON pm.profile_target = gs.profile_target AND pm.date = ?
      WHERE gs.date = ? ${regionSql}
    `).all(d7 || latestDate, dm || latestDate, latestDate, ...regionArg);

    const sorted = isNumeric
      ? rows.sort((a, b) => (b.cur || 0) - (a.cur || 0))
      : rows.sort((a, b) => specLevelToNumber(b.cur) - specLevelToNumber(a.cur));

    const result = sorted.slice(0, 100).map((row, i) => {
      const isClarity = clarityMembers.has(row.family_name);
      if (isNumeric) {
        return {
          rank: i + 1,
          name: row.family_name || row.profile_target,
          region: row.region,
          region_emoji: REGION_EMOJI[row.region] || '🌍',
          display: String(row.cur || 0),
          gain_7d:    row.v7 != null ? (row.cur || 0) - (row.v7 || 0) : null,
          gain_month: row.vm != null ? (row.cur || 0) - (row.vm || 0) : null,
          is_clarity: isClarity,
        };
      }
      return {
        rank: i + 1,
        name: row.family_name || row.profile_target,
        region: row.region,
        region_emoji: REGION_EMOJI[row.region] || '🌍',
        display: row.cur || '–',
        gain_7d:    row.v7 != null ? specLevelToNumber(row.cur) - specLevelToNumber(row.v7) : null,
        gain_month: row.vm != null ? specLevelToNumber(row.cur) - specLevelToNumber(row.vm) : null,
        is_clarity: isClarity,
      };
    });

    res.json(result);
  });

  // ── GET /stats ────────────────────────────────────────────────────────────────
  router.get('/stats', (req, res) => {
    const total  = db.prepare("SELECT COUNT(*) as c FROM tracked_players WHERE active = 1").get()?.c || 0;
    const daily  = db.prepare("SELECT COUNT(*) as c FROM tracked_players WHERE active=1 AND scrape_tier='daily'").get()?.c || 0;
    const latest = db.prepare('SELECT MAX(date) as d FROM global_snapshots').get()?.d || null;
    res.json({ total_players: total, daily_players: daily, latest_date: latest });
  });

  // ── GET /player/check (local pool lookup, no bdo-api) ────────────────────────
  router.get('/player/check', (req, res) => {
    const { name, region } = req.query;
    if (!name || !region) return res.status(400).json({ error: 'name and region required' });

    const tracked = db.prepare(
      `SELECT profile_target, last_scraped FROM tracked_players WHERE family_name = ? AND region = ? AND active = 1`
    ).get(name, region);

    if (!tracked) return res.json({ status: 'not_tracked' });

    const latestDate = db.prepare('SELECT MAX(date) as d FROM global_snapshots').get()?.d;
    const hasSnap = latestDate && db.prepare(
      `SELECT 1 FROM global_snapshots WHERE date = ? AND (profile_target = ? OR (family_name = ? AND region = ?))`
    ).get(latestDate, tracked.profile_target || '', name, region);

    return res.json({
      status: hasSnap ? 'has_data' : 'queued',
      last_scraped: tracked.last_scraped,
    });
  });

  // ── GET /player/search ────────────────────────────────────────────────────────
  router.get('/player/search', async (req, res) => {
    const { name, region = 'EU' } = req.query;
    if (!name) return res.status(400).json({ error: 'name required' });
    try {
      const r = await axios.get(`${BDO_API}/v1/adventurer/search`, {
        params: { query: name, region }, timeout: 15000
      });
      if (r.data?.status === 'started' || r.data?.status === 'pending') {
        return res.status(503).json({ error: 'bdo_unavailable' });
      }
      res.json(r.data);
    } catch (e) {
      res.status(502).json({ error: 'bdo_unavailable', detail: e.message });
    }
  });

  // ── POST /player/add ──────────────────────────────────────────────────────────
  router.post('/player/add', (req, res) => {
    const { profileTarget, familyName, region = 'EU', source = 'search' } = req.body;
    const today = new Date().toISOString().split('T')[0];

    if (profileTarget) {
      const existing = db.prepare('SELECT id FROM tracked_players WHERE profile_target = ?').get(profileTarget);
      if (existing) {
        // Name nachtragen, falls der Eintrag bisher nur die Profil-ID kennt (noetig
        // fuer die Uebernahme aus dem Gilden-Scrape, die ueber den Namen zuordnet).
        if (familyName) {
          db.prepare('UPDATE tracked_players SET family_name = ? WHERE profile_target = ? AND family_name IS NULL')
            .run(familyName, profileTarget);
        }
        return res.json({ added: false, message: 'Bereits im Pool (profileTarget)' });
      }
      db.prepare(`
        INSERT INTO tracked_players (profile_target, family_name, region, added_on, source, active)
        VALUES (?, ?, ?, ?, ?, 1)
      `).run(profileTarget, familyName || null, region, today, source);
      return res.json({ added: true });
    }

    if (familyName) {
      const existing = db.prepare('SELECT profile_target FROM tracked_players WHERE family_name = ? AND region = ?').get(familyName, region);
      if (existing) {
        const latestDate = db.prepare('SELECT MAX(date) as d FROM global_snapshots').get()?.d;
        const hasData = latestDate && db.prepare(
          `SELECT 1 FROM global_snapshots WHERE date = ? AND (profile_target = ? OR (family_name = ? AND region = ?))`
        ).get(latestDate, existing.profile_target || '', familyName, region);
        return res.json({ added: false, status: hasData ? 'has_data' : 'queued' });
      }
      db.prepare(`
        INSERT INTO tracked_players (family_name, region, added_on, source, active)
        VALUES (?, ?, ?, ?, 1)
      `).run(familyName, region, today, source);
      return res.json({ added: true });
    }

    return res.status(400).json({ error: 'profileTarget oder familyName erforderlich' });
  });

  // ── POST /admin/resolve (Scraper → trägt aufgelösten profileTarget ein) ───────
  router.post('/admin/resolve', (req, res) => {
    const token = req.headers['x-admin-token'];
    if (!token || token !== ADMIN_TOKEN) return res.status(401).json({ error: 'Unauthorized' });

    const { familyName, region, profileTarget } = req.body;
    if (!familyName || !region || !profileTarget) {
      return res.status(400).json({ error: 'familyName, region, profileTarget erforderlich' });
    }

    // Falls profileTarget bereits in anderem Eintrag (z.B. aus Clarity-Pool): Duplikat bereinigen
    const ptRow = db.prepare('SELECT id FROM tracked_players WHERE profile_target = ?').get(profileTarget);
    if (ptRow) {
      db.prepare('DELETE FROM tracked_players WHERE family_name = ? AND region = ? AND profile_target IS NULL').run(familyName, region);
      db.prepare('UPDATE tracked_players SET family_name = ? WHERE profile_target = ? AND family_name IS NULL').run(familyName, profileTarget);
      // Die Namenssuche hat den Spieler gerade gefunden: es gibt ihn, also wieder abrufen.
      db.prepare('UPDATE tracked_players SET active = 1, fail_count = 0 WHERE profile_target = ?').run(profileTarget);
      return res.json({ resolved: true, merged: true });
    }

    const result = db.prepare(
      'UPDATE tracked_players SET profile_target = ? WHERE family_name = ? AND region = ? AND profile_target IS NULL'
    ).run(profileTarget, familyName, region);

    if (result.changes === 0) {
      db.prepare(`
        INSERT OR IGNORE INTO tracked_players (profile_target, family_name, region, added_on, source, active)
        VALUES (?, ?, ?, ?, 'resolved', 1)
      `).run(profileTarget, familyName, region, new Date().toISOString().split('T')[0]);
    }

    res.json({ resolved: true, merged: false });
  });

  // ── Clarity-Mitglieder aus dem Gilden-Scrape uebernehmen ─────────────────────
  // Der taegliche Gilden-Scrape liest jedes Mitglied ohnehin. Seine Werte werden
  // hier in die Weltdaten gespiegelt und der Spieler als heute abgerufen markiert,
  // damit der Welt-Scrape sein Kontingent fuer alle anderen nutzt. Private Profile
  // (life_fame 0) werden nicht gespiegelt.
  router.mirrorGuildSnapshots = function mirrorGuildSnapshots(date, region = 'EU') {
    const today = new Date().toISOString().split('T')[0];
    const rows = db.prepare('SELECT * FROM snapshots WHERE date = ? AND life_fame > 0').all(date);
    const findPlayer = db.prepare(`
      SELECT profile_target FROM tracked_players
      WHERE family_name = ? AND region = ? AND profile_target IS NOT NULL AND profile_target NOT LIKE 'ts:%'
      ORDER BY active DESC LIMIT 1
    `);
    const prevSnap = db.prepare(
      'SELECT * FROM global_snapshots WHERE profile_target = ? AND date < ? ORDER BY date DESC LIMIT 1'
    );
    const insert = db.prepare(`
      INSERT OR REPLACE INTO global_snapshots
        (date, profile_target, family_name, region, life_fame, contribution_points, energy,
         ${LIFESKILLS.map(s => `spec_${s}`).join(', ')})
      VALUES
        (@date, @profile_target, @family_name, @region, @life_fame, @contribution_points, @energy,
         ${LIFESKILLS.map(s => `@spec_${s}`).join(', ')})
    `);
    const touch = db.prepare(`
      UPDATE tracked_players
      SET last_scraped = @today, active = 1, fail_count = 0,
          last_change  = CASE WHEN @changed = 1 THEN @date ELSE last_change END
      WHERE profile_target = @profile_target
    `);
    let mirrored = 0;
    db.transaction(() => {
      for (const r of rows) {
        const player = findPlayer.get(r.family_name, region);
        if (!player) continue;
        const snap = {
          date, profile_target: player.profile_target, family_name: r.family_name, region,
          life_fame: r.life_fame, contribution_points: r.contribution_points || 0, energy: r.energy || 0,
        };
        for (const s of LIFESKILLS) snap[`spec_${s}`] = r[`spec_${s}`] || '';
        const changed = snapshotChanged(prevSnap.get(player.profile_target, date), snap);
        insert.run(snap);
        touch.run({ today, date, changed: changed ? 1 : 0, profile_target: player.profile_target });
        mirrored++;
      }
    })();
    console.log(`[${new Date().toISOString()}] global: ${mirrored}/${rows.length} Clarity-Mitglieder aus dem Gilden-Scrape fuer ${date} uebernommen`);
    return mirrored;
  };

  // ── GET /admin/pending (für Scraper) ─────────────────────────────────────────
  router.get('/admin/pending', (req, res) => {
    const token = req.headers['x-admin-token'];
    if (!token || token !== ADMIN_TOKEN) return res.status(401).json({ error: 'Unauthorized' });

    const today = new Date().toISOString().split('T')[0];
    const limit = parseInt(req.query.limit) || null;

    const sql = `
      SELECT profile_target, region, family_name, scrape_tier
      FROM tracked_players
      WHERE active = 1
      AND (source IS NULL OR source != 'timestorm')
      AND (last_scraped IS NULL OR last_scraped < ?)
      ORDER BY
        (profile_target IS NOT NULL) DESC,
        last_scraped ASC NULLS LAST
      ${limit ? 'LIMIT ?' : ''}
    `;

    const players = limit
      ? db.prepare(sql).all(today, limit)
      : db.prepare(sql).all(today);

    res.json({ date: today, players });
  });

  // ── POST /admin/bulk-snapshot (für Scraper) ───────────────────────────────────
  router.post('/admin/bulk-snapshot', (req, res) => {
    const token = req.headers['x-admin-token'];
    if (!token || token !== ADMIN_TOKEN) return res.status(401).json({ error: 'Unauthorized' });

    const { date, snapshots = [], failed = [], unresolvable = [] } = req.body;
    if (!date) return res.status(400).json({ error: 'date required' });

    const insertSnap = db.prepare(`
      INSERT OR REPLACE INTO global_snapshots
        (date, profile_target, family_name, region,
         life_fame, contribution_points, energy,
         ${LIFESKILLS.map(s => `spec_${s}`).join(', ')})
      VALUES
        (@date, @profile_target, @family_name, @region,
         @life_fame, @contribution_points, @energy,
         ${LIFESKILLS.map(s => `@spec_${s}`).join(', ')})
    `);

    const today = new Date().toISOString().split('T')[0];

    const updatePlayer = db.prepare(`
      UPDATE tracked_players
      SET last_scraped = @today,
          family_name  = @family_name,
          last_change  = CASE WHEN @changed = 1 THEN @date ELSE last_change END,
          scrape_tier  = @tier,
          fail_count   = 0
      WHERE profile_target = @profile_target
    `);

    const markInactive = db.prepare(
      `UPDATE tracked_players SET active = 0 WHERE profile_target = ?`
    );
    const deleteTsSnap = db.prepare(
      `DELETE FROM global_snapshots WHERE date = ? AND profile_target = ?`
    );
    const deactivateTsPlayer = db.prepare(
      `UPDATE tracked_players SET active = 0 WHERE profile_target = ? AND profile_target LIKE 'ts:%'`
    );

    db.transaction(() => {
      for (const snap of snapshots) {
        const prev = db.prepare(`
          SELECT * FROM global_snapshots WHERE profile_target = ? AND date < ?
          ORDER BY date DESC LIMIT 1
        `).get(snap.profile_target, date);

        const changed = snapshotChanged(prev, snap);

        insertSnap.run({ date, ...snap });
        updatePlayer.run({ today, date, family_name: snap.family_name, changed: changed ? 1 : 0, tier: 'daily', profile_target: snap.profile_target });
        const tsKey = `ts:${snap.region}:${snap.family_name}`;
        deleteTsSnap.run(date, tsKey);
        deactivateTsPlayer.run(tsKey);
      }

      // Fehlversuch zaehlen und den Spieler fuer heute als versucht markieren,
      // damit er hinten in die Warteschlange rueckt. Deaktiviert wird erst nach
      // MAX_FAILS Fehlversuchen in Folge.
      const countFail = db.prepare(
        'UPDATE tracked_players SET fail_count = COALESCE(fail_count, 0) + 1, last_scraped = ? WHERE profile_target = ?'
      );
      const getFails = db.prepare('SELECT fail_count FROM tracked_players WHERE profile_target = ?');
      for (const pt of failed) {
        countFail.run(today, pt);
        if ((getFails.get(pt)?.fail_count || 0) >= MAX_FAILS) markInactive.run(pt);
      }

      // Spieler die dauerhaft nicht auflösbar sind (400 vom Search-Endpoint) → deaktivieren
      const deactivateByName = db.prepare(
        'UPDATE tracked_players SET active = 0 WHERE family_name = ? AND region = ? AND profile_target IS NULL'
      );
      for (const { familyName, region } of unresolvable) {
        deactivateByName.run(familyName, region);
      }
    })();

    console.log(`[${new Date().toISOString()}] global bulk-snapshot: ${snapshots.length} gespeichert, ${failed.length} fehlgeschlagen, ${unresolvable.length} deaktiviert für ${date}`);
    res.json({ saved: snapshots.length, failed: failed.length, deactivated: unresolvable.length, date });
  });

  // ── POST /admin/timestorm-snapshot (Asiatische Spieler direkt von timestorm.de) ─
  router.post('/admin/timestorm-snapshot', (req, res) => {
    const token = req.headers['x-admin-token'];
    if (!token || token !== ADMIN_TOKEN) return res.status(401).json({ error: 'Unauthorized' });

    const { date, players = [] } = req.body;
    if (!date) return res.status(400).json({ error: 'date required' });

    const upsertPlayer = db.prepare(`
      INSERT INTO tracked_players (profile_target, family_name, region, added_on, source, active, last_scraped)
      VALUES (?, ?, ?, ?, 'timestorm', 1, ?)
      ON CONFLICT(profile_target) DO UPDATE SET
        active       = 1,
        last_scraped = excluded.last_scraped
    `);

    const insertSnap = db.prepare(`
      INSERT OR REPLACE INTO global_snapshots
        (date, profile_target, family_name, region,
         life_fame, contribution_points, energy,
         ${LIFESKILLS.map(s => `spec_${s}`).join(', ')})
      VALUES
        (@date, @profile_target, @family_name, @region,
         @life_fame, @contribution_points, @energy,
         ${LIFESKILLS.map(s => `@spec_${s}`).join(', ')})
    `);

    // Nur überspringen wenn für HEUTE bereits ein echter (nicht-ts:) Snapshot existiert
    const hasTodaySnap = db.prepare(
      "SELECT id FROM global_snapshots WHERE date = ? AND profile_target NOT LIKE 'ts:%' AND family_name = ? AND region = ?"
    );

    let skipped = 0;
    db.transaction(() => {
      for (const p of players) {
        if (hasTodaySnap.get(date, p.familyName, p.region)) { skipped++; continue; }

        const pt = `ts:${p.region}:${p.familyName}`;
        upsertPlayer.run(pt, p.familyName, p.region, date, date);

        const snap = {
          date,
          profile_target:      pt,
          family_name:         p.familyName,
          region:              p.region,
          life_fame:           p.life_fame || 0,
          contribution_points: 0,
          energy:              0,
        };
        for (const s of LIFESKILLS) snap[`spec_${s}`] = p[`spec_${s}`] || '';
        insertSnap.run(snap);
      }
    })();

    const saved = players.length - skipped;
    console.log(`[${new Date().toISOString()}] timestorm-snapshot: ${saved} gespeichert, ${skipped} übersprungen (bereits via bdo-api) für ${date}`);
    res.json({ saved, skipped, date });
  });

  // ── POST /admin/seed-players (add Western players discovered via timestorm) ───
  router.post('/admin/seed-players', (req, res) => {
    const token = req.headers['x-admin-token'];
    if (!token || token !== ADMIN_TOKEN) return res.status(401).json({ error: 'Unauthorized' });

    const { players = [] } = req.body;

    let added = 0;
    const checkExisting = db.prepare(
      'SELECT id FROM tracked_players WHERE family_name = ? AND region = ? AND active = 1'
    );
    const insert = db.prepare(`
      INSERT INTO tracked_players (family_name, region, profile_target, added_on, source, active)
      VALUES (?, ?, NULL, date('now'), 'timestorm-web', 1)
    `);

    db.transaction(() => {
      for (const { familyName, region } of players) {
        if (!checkExisting.get(familyName, region)) {
          insert.run(familyName, region);
          added++;
        }
      }
    })();

    console.log(`[${new Date().toISOString()}] seed-players: ${added} new players added from timestorm (${players.length} total)`);
    res.json({ added, skipped: players.length - added, total: players.length });
  });

  return router;
};
