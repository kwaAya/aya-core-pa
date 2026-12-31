const path = require('path');
const USE_PG = !!process.env.DATABASE_URL;

if (USE_PG) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 5,
  });

  console.log('[db] using Postgres');

  async function initSchema() {
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS tasks (
          id SERIAL PRIMARY KEY,
          title TEXT NOT NULL,
          notes TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          priority TEXT NOT NULL DEFAULT 'normal',
          remind_at TEXT,
          reminded INTEGER NOT NULL DEFAULT 0,
          stale_days INTEGER NOT NULL DEFAULT 3,
          stale_minutes INTEGER DEFAULT 4320,
          recurring TEXT,
          last_touched_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT
        );
        CREATE TABLE IF NOT EXISTS users (
          id SERIAL PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          name TEXT,
          password_hash TEXT NOT NULL,
          password_salt TEXT NOT NULL,
          created_at TEXT NOT NULL,
          profile_text TEXT
        );
        CREATE TABLE IF NOT EXISTS finance_entries (
          id SERIAL PRIMARY KEY,
          type TEXT NOT NULL DEFAULT 'expense',
          amount DOUBLE PRECISION NOT NULL,
          category TEXT NOT NULL DEFAULT 'general',
          note TEXT,
          merchant TEXT,
          source TEXT DEFAULT 'manual',
          imported_date TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS merchant_category_map (
          id SERIAL PRIMARY KEY,
          pattern TEXT NOT NULL UNIQUE,
          category TEXT NOT NULL,
          hit_count INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS bank_settings (
          key TEXT PRIMARY KEY,
          value TEXT
        );
        CREATE TABLE IF NOT EXISTS budget_baselines (
          category TEXT PRIMARY KEY,
          avg_weekly DOUBLE PRECISION NOT NULL DEFAULT 0,
          sample_weeks INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_history (
          id SERIAL PRIMARY KEY,
          chat_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_history_chat_id ON chat_history(chat_id, created_at);
        CREATE TABLE IF NOT EXISTS engagement_events (
          id SERIAL PRIMARY KEY,
          task_id INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          hour_of_day INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          user_id INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_engagement_events_hour ON engagement_events(hour_of_day);
        CREATE TABLE IF NOT EXISTS task_steps (
          id SERIAL PRIMARY KEY,
          task_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          position INTEGER NOT NULL DEFAULT 0,
          text TEXT NOT NULL,
          est_min INTEGER,
          done INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_steps_task ON task_steps (user_id, task_id, position);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS usage_events (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          kind TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_usage_user_kind ON usage_events(user_id, kind, created_at);
        CREATE TABLE IF NOT EXISTS billing_events (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          provider TEXT NOT NULL,
          provider_ref TEXT UNIQUE,
          status TEXT,
          amount DOUBLE PRECISION,
          plan TEXT,
          payload TEXT,
          created_at TEXT NOT NULL
        );
      `);
      await client.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS payfast_token TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_chat_id TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS telegram_link_code TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verification_required INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_code_hash TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_code_expires_at TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_code_sent_at TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_attempts INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_channel TEXT NOT NULL DEFAULT 'telegram';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS escalation_prefs TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS morning_brief_enabled INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS morning_brief_hour INTEGER NOT NULL DEFAULT 5;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE vis_context ADD COLUMN IF NOT EXISTS self_knowledge TEXT;
        ALTER TABLE merchant_category_map ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE chat_history ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE budget_baselines ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE engagement_events ADD COLUMN IF NOT EXISTS user_id INTEGER;
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          endpoint TEXT NOT NULL,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
      `);
      await client.query(`
        ALTER TABLE budget_baselines DROP CONSTRAINT IF EXISTS budget_baselines_pkey;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_baselines_user_cat ON budget_baselines(user_id, category);
      `).catch(e => console.warn('[db] baselines index:', e.message));
      // per-user merchant map: drop the old global unique, add a composite one
      await client.query(`
        ALTER TABLE merchant_category_map DROP CONSTRAINT IF EXISTS merchant_category_map_pattern_key;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mcm_user_pattern ON merchant_category_map(user_id, pattern) WHERE user_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mcm_pattern_global ON merchant_category_map(pattern) WHERE user_id IS NULL;
      `).catch(e => console.warn('[db] mcm index:', e.message));
      await client.query(`
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS next_ping_at TEXT;
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS ping_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS start_at TEXT;
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_at TEXT;
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source TEXT;
        ALTER TABLE finance_entries ADD COLUMN IF NOT EXISTS user_id INTEGER;
        ALTER TABLE finance_entries ADD COLUMN IF NOT EXISTS data_role TEXT NOT NULL DEFAULT 'active';
      `);
      const chatId = process.env.TELEGRAM_CHAT_ID;
      if (chatId) {
        await client.query(
          `INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
          ['chat_id', String(chatId)]
        );
      }
      await client.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_text TEXT;
        CREATE TABLE IF NOT EXISTS categories (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(user_id, name)
        );
        CREATE TABLE IF NOT EXISTS budgets (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          category TEXT NOT NULL,
          monthly_limit DOUBLE PRECISION NOT NULL,
          source TEXT NOT NULL DEFAULT 'manual',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(user_id, category)
        );
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS vis_context (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL UNIQUE,
          identity TEXT,
          projects TEXT,
          cognitive_style TEXT,
          communication_style TEXT,
          sensory_preferences TEXT,
          creative_philosophy TEXT,
          quality_bar TEXT,
          life_context TEXT,
          open_loops TEXT,
          self_knowledge TEXT,
          updated_at TEXT NOT NULL
        );
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS import_jobs (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          result TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_import_jobs_user ON import_jobs(user_id, created_at);
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS life_anchors (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          anchor_type TEXT NOT NULL DEFAULT 'recurring',
          day_of_week INTEGER,
          start_time TEXT,
          end_time TEXT,
          date TEXT,
          notes TEXT,
          created_at TEXT NOT NULL
        );
      `);
      console.log('[db] schema ready');
    } finally {
      client.release();
    }
  }

  const ready = initSchema().catch(e => { console.error('[db] schema init failed:', e.message); throw e; });

  function convertPlaceholders(sql) {
    // Convert SQLite-specific syntax to Postgres
    let converted = sql
      // date('now', 'start of month') → DATE_TRUNC('month', NOW())
      .replace(/date\s*\(\s*'now'\s*,\s*'start of month'\s*\)/gi, "DATE_TRUNC('month', NOW())")
      // strftime('%Y-%m', col) → TO_CHAR(col::timestamp, 'YYYY-MM')
      .replace(/strftime\s*\(\s*'%Y-%m'\s*,\s*([^)]+?)\s*\)/gi, (_, col) => `TO_CHAR((${col.trim()})::timestamp, 'YYYY-MM')`)
      // strftime('%Y-%W', col) → TO_CHAR(col::timestamp, 'IYYY-IW')
      .replace(/strftime\s*\(\s*'%Y-%W'\s*,\s*([^)]+?)\s*\)/gi, (_, col) => `TO_CHAR((${col.trim()})::timestamp, 'IYYY-IW')`)
      // ON CONFLICT( → ON CONFLICT ( (add space for Postgres strictness)
      .replace(/ON CONFLICT\(/g, 'ON CONFLICT (');
    // Convert ? placeholders to $1, $2...
    let i = 0;
    return converted.replace(/\?/g, () => `$${++i}`);
  }

  function prepare(sql) {
    const pgSQL = convertPlaceholders(sql);
    return {
      async all(...params) {
        const flat = params.flat();
        const { rows } = await pool.query(pgSQL, flat.length ? flat : undefined);
        return rows;
      },
      async get(...params) {
        const flat = params.flat();
        const { rows } = await pool.query(pgSQL, flat.length ? flat : undefined);
        return rows[0] || null;
      },
      async run(...params) {
        const flat = params.flat();
        // Try with RETURNING id first, fall back without
        const returningSQL = /^\s*INSERT/i.test(pgSQL) ? pgSQL + ' RETURNING id' : pgSQL;
        try {
          const { rows, rowCount } = await pool.query(returningSQL, flat.length ? flat : undefined);
          return { lastInsertRowid: rows?.[0]?.id, changes: rowCount };
        } catch {
          const { rowCount } = await pool.query(pgSQL, flat.length ? flat : undefined);
          return { lastInsertRowid: null, changes: rowCount };
        }
      },
    };
  }

  async function exec(sql) {
    await pool.query(sql);
  }

  function transaction(fn) {
    return async function(rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const row of rows) {
          await fn(row, client);
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    };
  }

  module.exports = { prepare, exec, transaction, pool, ready, USE_PG: true };

} else {
  const Database = require('better-sqlite3');
  const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..');
  const sqliteDb = new Database(path.join(DATA_DIR, 'data.sqlite'));
  console.log('[db] using SQLite at', path.join(DATA_DIR, 'data.sqlite'));

  sqliteDb.pragma('journal_mode = WAL');

  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, notes TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      priority TEXT NOT NULL DEFAULT 'normal',
      remind_at TEXT, reminded INTEGER NOT NULL DEFAULT 0,
      stale_days INTEGER NOT NULL DEFAULT 3,
      stale_minutes INTEGER DEFAULT 4320,
      recurring TEXT, last_touched_at TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS finance_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT 'expense', amount REAL NOT NULL,
      category TEXT NOT NULL DEFAULT 'general', note TEXT,
      merchant TEXT, source TEXT DEFAULT 'manual',
      imported_date TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS merchant_category_map (
      id INTEGER PRIMARY KEY AUTOINCREMENT, pattern TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL, hit_count INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bank_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      profile_text TEXT
    );
    CREATE TABLE IF NOT EXISTS budget_baselines (
      category TEXT PRIMARY KEY, avg_weekly REAL NOT NULL DEFAULT 0,
      sample_weeks INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_history_chat_id ON chat_history(chat_id, created_at);
    CREATE TABLE IF NOT EXISTS engagement_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      hour_of_day INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_engagement_events_hour ON engagement_events(hour_of_day);
    CREATE TABLE IF NOT EXISTS task_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL,
      est_min INTEGER,
      done INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_steps_task ON task_steps (user_id, task_id, position);
  `);

  const finCols  = sqliteDb.prepare('PRAGMA table_info(finance_entries)').all().map(c => c.name);
  const taskCols = sqliteDb.prepare('PRAGMA table_info(tasks)').all().map(c => c.name);
  if (!finCols.includes('merchant'))      sqliteDb.exec('ALTER TABLE finance_entries ADD COLUMN merchant TEXT');
  if (!finCols.includes('source'))        sqliteDb.exec("ALTER TABLE finance_entries ADD COLUMN source TEXT DEFAULT 'manual'");
  if (!finCols.includes('imported_date')) sqliteDb.exec('ALTER TABLE finance_entries ADD COLUMN imported_date TEXT');
  if (!taskCols.includes('priority'))     sqliteDb.exec("ALTER TABLE tasks ADD COLUMN priority TEXT DEFAULT 'normal'");
  if (!taskCols.includes('recurring'))    sqliteDb.exec('ALTER TABLE tasks ADD COLUMN recurring TEXT');
  if (!taskCols.includes('stale_minutes')) {
    sqliteDb.exec('ALTER TABLE tasks ADD COLUMN stale_minutes INTEGER DEFAULT 4320');
    if (taskCols.includes('stale_days')) sqliteDb.exec('UPDATE tasks SET stale_minutes = stale_days * 1440');
  }
  if (!taskCols.includes('next_ping_at')) sqliteDb.exec('ALTER TABLE tasks ADD COLUMN next_ping_at TEXT');
  if (!taskCols.includes('ping_count'))   sqliteDb.exec('ALTER TABLE tasks ADD COLUMN ping_count INTEGER DEFAULT 0');
  if (!taskCols.includes('start_at'))     sqliteDb.exec('ALTER TABLE tasks ADD COLUMN start_at TEXT');
  if (!taskCols.includes('due_at'))       sqliteDb.exec('ALTER TABLE tasks ADD COLUMN due_at TEXT');
  if (!taskCols.includes('user_id'))      sqliteDb.exec('ALTER TABLE tasks ADD COLUMN user_id INTEGER');
  if (!taskCols.includes('source'))       sqliteDb.exec('ALTER TABLE tasks ADD COLUMN source TEXT');
  if (!finCols.includes('user_id'))       sqliteDb.exec('ALTER TABLE finance_entries ADD COLUMN user_id INTEGER');
  if (!finCols.includes('data_role'))     sqliteDb.exec("ALTER TABLE finance_entries ADD COLUMN data_role TEXT NOT NULL DEFAULT 'active'");
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      kind TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usage_user_kind ON usage_events(user_id, kind, created_at);
    CREATE TABLE IF NOT EXISTS billing_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      provider TEXT NOT NULL, provider_ref TEXT UNIQUE, status TEXT,
      amount REAL, plan TEXT, payload TEXT, created_at TEXT NOT NULL
    );
  `);
  const mcmCols = sqliteDb.prepare('PRAGMA table_info(merchant_category_map)').all().map(c => c.name);
  if (!mcmCols.includes('user_id')) sqliteDb.exec('ALTER TABLE merchant_category_map ADD COLUMN user_id INTEGER');
  sqliteDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_mcm_user_pattern ON merchant_category_map(user_id, pattern) WHERE user_id IS NOT NULL');
  sqliteDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_mcm_pattern_global ON merchant_category_map(pattern) WHERE user_id IS NULL');
  const chCols = sqliteDb.prepare('PRAGMA table_info(chat_history)').all().map(c => c.name);
  if (!chCols.includes('user_id')) sqliteDb.exec('ALTER TABLE chat_history ADD COLUMN user_id INTEGER');
  const blCols = sqliteDb.prepare('PRAGMA table_info(budget_baselines)').all().map(c => c.name);
  if (!blCols.includes('user_id')) sqliteDb.exec('ALTER TABLE budget_baselines ADD COLUMN user_id INTEGER');
  sqliteDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_baselines_user_cat ON budget_baselines(user_id, category)');
  const engCols = sqliteDb.prepare('PRAGMA table_info(engagement_events)').all().map(c => c.name);
  if (!engCols.includes('user_id'))       sqliteDb.exec('ALTER TABLE engagement_events ADD COLUMN user_id INTEGER');
  const userCols = sqliteDb.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!userCols.includes('name'))         sqliteDb.exec('ALTER TABLE users ADD COLUMN name TEXT');
  if (!userCols.includes('profile_text')) sqliteDb.exec('ALTER TABLE users ADD COLUMN profile_text TEXT');
  if (!userCols.includes('plan'))              sqliteDb.exec("ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'");
  if (!userCols.includes('plan_expires_at'))   sqliteDb.exec('ALTER TABLE users ADD COLUMN plan_expires_at TEXT');
  if (!userCols.includes('payfast_token'))     sqliteDb.exec('ALTER TABLE users ADD COLUMN payfast_token TEXT');
  if (!userCols.includes('telegram_chat_id'))  sqliteDb.exec('ALTER TABLE users ADD COLUMN telegram_chat_id TEXT');
  if (!userCols.includes('telegram_link_code'))sqliteDb.exec('ALTER TABLE users ADD COLUMN telegram_link_code TEXT');
  if (!userCols.includes('email_verified_at')) sqliteDb.exec('ALTER TABLE users ADD COLUMN email_verified_at TEXT');
  if (!userCols.includes('email_verification_required')) sqliteDb.exec('ALTER TABLE users ADD COLUMN email_verification_required INTEGER NOT NULL DEFAULT 0');
  if (!userCols.includes('verification_code_hash')) sqliteDb.exec('ALTER TABLE users ADD COLUMN verification_code_hash TEXT');
  if (!userCols.includes('verification_code_expires_at')) sqliteDb.exec('ALTER TABLE users ADD COLUMN verification_code_expires_at TEXT');
  if (!userCols.includes('verification_code_sent_at')) sqliteDb.exec('ALTER TABLE users ADD COLUMN verification_code_sent_at TEXT');
  if (!userCols.includes('verification_attempts')) sqliteDb.exec('ALTER TABLE users ADD COLUMN verification_attempts INTEGER NOT NULL DEFAULT 0');
  if (!userCols.includes('notification_channel')) sqliteDb.exec("ALTER TABLE users ADD COLUMN notification_channel TEXT NOT NULL DEFAULT 'telegram'");
  if (!userCols.includes('escalation_prefs'))           sqliteDb.exec('ALTER TABLE users ADD COLUMN escalation_prefs TEXT');
  if (!userCols.includes('morning_brief_enabled'))      sqliteDb.exec('ALTER TABLE users ADD COLUMN morning_brief_enabled INTEGER NOT NULL DEFAULT 0');
  if (!userCols.includes('morning_brief_hour'))         sqliteDb.exec('ALTER TABLE users ADD COLUMN morning_brief_hour INTEGER NOT NULL DEFAULT 5'); // 05:00 UTC = 07:00 SAST
  if (!userCols.includes('is_owner'))                   sqliteDb.exec('ALTER TABLE users ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0');
  // Migrate vis_context to add self_knowledge column if not present
  try {
    const visCols = sqliteDb.prepare('PRAGMA table_info(vis_context)').all().map(c => c.name);
    if (!visCols.includes('self_knowledge')) sqliteDb.exec('ALTER TABLE vis_context ADD COLUMN self_knowledge TEXT');
  } catch { /* table may not exist yet — CREATE TABLE IF NOT EXISTS handles it */ }
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS budgets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      monthly_limit REAL NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, category)
    );
  `);
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, name)
    );
  `);
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
  `);
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS vis_context (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      identity TEXT,
      projects TEXT,
      cognitive_style TEXT,
      communication_style TEXT,
      sensory_preferences TEXT,
      creative_philosophy TEXT,
      quality_bar TEXT,
      life_context TEXT,
      open_loops TEXT,
      self_knowledge TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS life_anchors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      anchor_type TEXT NOT NULL DEFAULT 'recurring',
      day_of_week INTEGER,
      start_time TEXT,
      end_time TEXT,
      date TEXT,
      notes TEXT,
      created_at TEXT NOT NULL
    );
  `);
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS import_jobs (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_import_jobs_user ON import_jobs(user_id, created_at);
  `);

  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (chatId && !sqliteDb.prepare("SELECT value FROM settings WHERE key='chat_id'").get()) {
    sqliteDb.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run('chat_id', String(chatId));
  }

  function prepare(sql) {
    const stmt = sqliteDb.prepare(sql);
    return {
      all:    (...params) => Promise.resolve(stmt.all(...params.flat())),
      get:    (...params) => Promise.resolve(stmt.get(...params.flat()) || null),
      run:    (...params) => { const r = stmt.run(...params.flat()); return Promise.resolve({ lastInsertRowid: r.lastInsertRowid, changes: r.changes }); },
      allSync:(...params) => stmt.all(...params.flat()),
      getSync:(...params) => stmt.get(...params.flat()) || null,
      runSync:(...params) => stmt.run(...params.flat()),
    };
  }

  function exec(sql) { sqliteDb.exec(sql); return Promise.resolve(); }

  function transaction(fn) {
    return async function(rows) {
      const tx = sqliteDb.transaction(rowArr => { for (const r of rowArr) fn(r); });
      tx(rows);
    };
  }

  module.exports = { prepare, exec, transaction, sqliteDb, ready: Promise.resolve(), USE_PG: false };
}