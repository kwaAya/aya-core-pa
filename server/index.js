require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const path = require('path');
const db = require('./db');
const { initBot, getBotUsername, ensureBotUsername } = require('./telegram');
const {
  getPublicKey: getPushPublicKey,
  saveSubscription: savePushSubscription,
  removeSubscription: removePushSubscription,
} = require('./push');
const { startScheduler } = require('./scheduler');
const { registerChatRoutes } = require('./webchat'); const { registerCalendarRoutes } = require('./calendar'); const { registerItineraryRoutes } = require('./itinerary'); const { registerTaskAiRoutes } = require('./task-ai');
const { attachUser, registerAuthRoutes, requireUser } = require('./auth');
const { enforceQuota, rateLimit } = require('./plan');
const { registerBillingRoutes } = require('./billing');
const { seedOwnerContext } = require('./vis');

const app = express();
app.set('trust proxy', 1); // Railway sits behind a proxy — needed for correct req.ip
app.set('etag', false); // per-user JSON endpoints must never be conditionally cached (was causing 304s with empty bodies)
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
  next();
});

// Same-origin only. Cookie auth + open CORS is how people get their sessions stolen.
app.use(cors({ origin: process.env.APP_URL || false, credentials: true }));

// Baseline security headers (no new dependency).
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(self), camera=(), microphone=(self)',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  });
  next();
});

// PayFast ITN needs the raw body to verify the signature — must come before express.json.
app.use('/api/billing/payfast/itn', express.raw({ type: '*/*', limit: '1mb' }));

app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());
app.use(attachUser);

// Brute-force protection on the auth surface.
app.use('/api/auth/login',  rateLimit({ windowMs: 15 * 60_000, max: 10, key: r => r.ip }));
app.use('/api/auth/signup', rateLimit({ windowMs: 60 * 60_000, max: 5,  key: r => r.ip }));
app.use('/api/auth/verify-email', rateLimit({ windowMs: 15 * 60_000, max: 10, key: r => r.ip }));
app.use('/api/auth/resend-verification', rateLimit({ windowMs: 60 * 60_000, max: 5, key: r => r.ip }));

registerAuthRoutes(app);
registerBillingRoutes(app);

// Old shared-token gate removed — superseded by real per-user auth (see auth.js).

app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── Tasks ───────────────────────────────────────────────────────────────────

app.get('/api/tasks', requireUser, async (req, res) => {
  try {
    const tasks = await db.prepare(
      `SELECT * FROM tasks WHERE user_id = ? ORDER BY
        CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 WHEN 'low' THEN 2 ELSE 1 END ASC,
        CASE WHEN COALESCE(due_at, remind_at, start_at) IS NULL THEN 1 ELSE 0 END ASC,
        COALESCE(due_at, remind_at, start_at) ASC,
        status DESC,
        created_at DESC`
    ).all(req.userId);
    res.json(tasks);
  } catch (err) {
    console.error('[tasks GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks', requireUser, async (req, res) => {
  const { title, notes, remind_at, stale_days, stale_minutes, priority, recurring, start_at, due_at } = req.body;
  if (!title || !title.trim()) {
    return res.status(400).json({ error: 'title is required' });
  }
  // accept stale_minutes directly, or convert stale_days for backwards compat
  const staleMins = stale_minutes
    ? parseInt(stale_minutes, 10)
    : (stale_days ? parseInt(stale_days, 10) * 1440 : 4320); // default 3 days

  const now = new Date().toISOString();
  try {
    const result = await db.prepare(
      `INSERT INTO tasks (title, notes, remind_at, stale_minutes, priority, recurring, start_at, due_at, last_touched_at, created_at, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      title.trim(),
      notes || null,
      remind_at || null,
      staleMins,
      priority || 'normal',
      recurring || null,
      start_at || null,
      due_at || null,
      now,
      now,
      req.userId
    );

    const task = await db.prepare(`SELECT * FROM tasks WHERE id = ? AND user_id = ?`).get(result.lastInsertRowid, req.userId);
    res.status(201).json(task);
  } catch (err) {
    console.error('[tasks POST] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Bulk task actions ──────────────────────────────────────────────────────────
app.post('/api/tasks/bulk-done', requireUser, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });
  const now = new Date().toISOString();
  try {
    const placeholders = ids.map(() => '?').join(',');
    await db.prepare(
      `UPDATE tasks SET status='done', last_touched_at=? WHERE id IN (${placeholders}) AND user_id=? AND status='open'`
    ).run(now, ...ids, req.userId);
    res.json({ ok: true, updated: ids.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks/bulk-delete', requireUser, async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });
  try {
    const placeholders = ids.map(() => '?').join(',');
    // Only delete open tasks — completed tasks stay in history
    await db.prepare(
      `DELETE FROM tasks WHERE id IN (${placeholders}) AND user_id=? AND status='open'`
    ).run(...ids, req.userId);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/tasks/:id', requireUser, async (req, res) => {
  const { id } = req.params;
  const { title, notes, status, remind_at, stale_days, stale_minutes, priority, recurring, touch, start_at, due_at } = req.body;

  try {
    const existing = await db.prepare(`SELECT * FROM tasks WHERE id = ? AND user_id = ?`).get(id, req.userId);
    if (!existing) return res.status(404).json({ error: 'not found' });

    // compute stale_minutes from either field
    let newStaleMins = existing.stale_minutes || (existing.stale_days || 3) * 1440;
    if (stale_minutes !== undefined) newStaleMins = parseInt(stale_minutes, 10);
    else if (stale_days !== undefined) newStaleMins = parseInt(stale_days, 10) * 1440;

    const remindChanged = remind_at !== undefined && remind_at !== existing.remind_at;
    const becameDone     = status === 'done' && existing.status !== 'done';
    const resetPing      = remindChanged || becameDone;

    const updated = {
      title:           title     !== undefined ? title     : existing.title,
      notes:           notes     !== undefined ? notes     : existing.notes,
      status:          status    !== undefined ? status    : existing.status,
      remind_at:       remind_at !== undefined ? remind_at : existing.remind_at,
      start_at:        start_at  !== undefined ? start_at  : existing.start_at,
      due_at:          due_at    !== undefined ? due_at    : existing.due_at,
      stale_minutes:   newStaleMins,
      priority:        priority  !== undefined ? priority  : existing.priority,
      recurring:       recurring !== undefined ? recurring : existing.recurring,
      last_touched_at: touch ? new Date().toISOString() : existing.last_touched_at,
      reminded:        remindChanged ? 0 : existing.reminded,
      ping_count:      resetPing ? 0 : existing.ping_count,
      next_ping_at:    resetPing ? null : existing.next_ping_at,
    };

    await db.prepare(
      `UPDATE tasks SET title=?, notes=?, status=?, remind_at=?, start_at=?, due_at=?, stale_minutes=?, priority=?, recurring=?, last_touched_at=?, reminded=?, ping_count=?, next_ping_at=? WHERE id=? AND user_id=?`
    ).run(
      updated.title, updated.notes, updated.status, updated.remind_at, updated.start_at, updated.due_at,
      updated.stale_minutes, updated.priority, updated.recurring,
      updated.last_touched_at, updated.reminded, updated.ping_count, updated.next_ping_at, id, req.userId
    );

    const task = await db.prepare(`SELECT * FROM tasks WHERE id = ? AND user_id = ?`).get(id, req.userId);
    res.json(task);
  } catch (err) {
    console.error('[tasks PATCH] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tasks/:id', requireUser, async (req, res) => {
  try {
    const existing = await db.prepare(`SELECT status FROM tasks WHERE id = ? AND user_id = ?`).get(req.params.id, req.userId);
    if (!existing) return res.status(404).json({ error: 'not found' });
    if (existing.status === 'done') {
      return res.status(400).json({ error: 'completed tasks are kept in history to preserve your streak' });
    }
    await db.prepare(`DELETE FROM tasks WHERE id = ? AND user_id = ?`).run(req.params.id, req.userId);
    res.status(204).end();
  } catch (err) {
    console.error('[tasks DELETE] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Finance ──────────────────────────────────────────────────────────────────

const multer = require('multer');
const os     = require('os');
const {
  parseStatementFile,
  commitTransactions,
  deduplicateTransactions,
  countEntriesInPeriod,
  replaceAndCommitTransactions,
  learnMerchantCategory,
  surfaceImportPatterns,
  categoriseWithAI,
  buildImportSummary,
  normaliseMerchant,
  detectRecurring,
} = require('./finance-import');
const { getProviderPlan } = require('./ai-providers');
const { sendMessage } = require('./telegram');

// store uploads in OS temp dir, deleted immediately after parse
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 25 * 1024 * 1024 } }); // raised to 25MB for multi-month statements

app.get('/api/finance', requireUser, async (req, res) => {
  try {
    const entries = await db.prepare(
      `SELECT * FROM finance_entries WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`
    ).all(req.userId);

    const totals = await db.prepare(
      `SELECT type, SUM(amount) as total FROM finance_entries WHERE user_id = ? AND category != 'transfers' AND data_role = 'active' GROUP BY type`
    ).all(req.userId);

    const calUtil = require('./calendar');
    const SAST = 'Africa/Johannesburg';
    const localNow = calUtil.utcToLocal(Date.now(), SAST);
    const monthStart = localNow.date.slice(0, 7) + '-01';
    const byCategory = await db.prepare(
      `SELECT category, type, SUM(amount) as total
       FROM finance_entries
       WHERE created_at >= ? AND user_id = ? AND category != 'transfers' AND data_role = 'active'
       GROUP BY category, type
       ORDER BY total DESC`
    ).all(monthStart, req.userId);

    // Previous month totals for month-over-month comparison
    const [y, m] = localNow.date.split('-').map(Number);
    const prevY = m === 1 ? y - 1 : y;
    const prevM = m === 1 ? 12 : m - 1;
    const prevMonthStart = `${prevY}-${String(prevM).padStart(2,'0')}-01`;
    const prevMonthEnd   = `${y}-${String(m).padStart(2,'0')}-01`;
    const prevTotals = await db.prepare(
      `SELECT type, SUM(amount) as total FROM finance_entries
       WHERE user_id = ? AND category != 'transfers'
         AND COALESCE(imported_date, created_at) >= ? AND COALESCE(imported_date, created_at) < ?
       GROUP BY type`
    ).all(req.userId, prevMonthStart, prevMonthEnd);

    // weekly net trend, last 8 weeks (Sunday-start buckets, computed in JS for SQLite/Postgres parity)
    const trendCutoff = new Date();
    trendCutoff.setDate(trendCutoff.getDate() - 56);
    const trendRows = await db.prepare(
      `SELECT type, amount, created_at FROM finance_entries WHERE created_at >= ? AND user_id = ? AND category != 'transfers'`
    ).all(trendCutoff.toISOString(), req.userId);
    const weekBuckets = {};
    trendRows.forEach(r => {
      const d = new Date(r.created_at);
      const weekStart = new Date(d);
      weekStart.setDate(d.getDate() - d.getDay());
      const key = weekStart.toISOString().slice(0, 10);
      weekBuckets[key] = (weekBuckets[key] || 0) + (r.type === 'income' ? r.amount : -r.amount);
    });
    const trend = [];
    for (let i = 7; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - d.getDay() - i * 7);
      const key = d.toISOString().slice(0, 10);
      trend.push({ week: key, net: weekBuckets[key] || 0 });
    }

    res.json({ entries, totals, byCategory, trend, prevTotals });
  } catch (err) {
    console.error('[finance GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/finance', requireUser, async (req, res) => {
  const { type, amount, category, note } = req.body;
  if (!amount || isNaN(amount) || amount <= 0) {
    return res.status(400).json({ error: 'valid amount is required' });
  }
  const now = new Date().toISOString();
  try {
    const result = await db.prepare(
      `INSERT INTO finance_entries (type, amount, category, note, created_at, user_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      type || 'expense',
      parseFloat(amount),
      category || 'general',
      note || null,
      now,
      req.userId
    );

    const entry = await db.prepare(`SELECT * FROM finance_entries WHERE id = ? AND user_id = ?`).get(result.lastInsertRowid, req.userId);
    res.status(201).json(entry);
  } catch (err) {
    console.error('[finance POST] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Clear only the authenticated user's finance entries. The explicit phrase is
// intentional: this endpoint is destructive and should not be triggered by an
// accidental empty DELETE request.
app.delete('/api/finance', requireUser, async (req, res) => {
  if (req.body?.confirm !== 'CLEAR_FINANCE_DATA') {
    return res.status(400).json({ error: 'confirmation required', confirm: 'CLEAR_FINANCE_DATA' });
  }
  try {
    const result = await db.prepare(`DELETE FROM finance_entries WHERE user_id = ?`).run(req.userId);
    res.json({ ok: true, deleted: result.changes || 0 });
  } catch (err) {
    console.error('[finance CLEAR] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Clear ALL finance data including merchant map and budget baselines.
// Harder confirmation phrase intentionally differs from the softer DELETE /api/finance.
app.delete('/api/finance/clear-all', requireUser, async (req, res) => {
  if (req.body?.confirm !== 'DELETE') {
    return res.status(400).json({ error: 'confirmation required', hint: 'send { "confirm": "DELETE" } in the body' });
  }
  try {
    const entries   = await db.prepare(`DELETE FROM finance_entries WHERE user_id = ?`).run(req.userId);
    const mcm       = await db.prepare(`DELETE FROM merchant_category_map WHERE user_id = ?`).run(req.userId);
    const baselines = await db.prepare(`DELETE FROM budget_baselines WHERE user_id = ?`).run(req.userId);
    const deleted   = (entries.changes || 0) + (mcm.changes || 0) + (baselines.changes || 0);
    res.json({ ok: true, deleted });
  } catch (err) {
    console.error('[finance/clear-all DELETE] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// History entries (prior months, data_role='history')
app.get('/api/finance/history', requireUser, async (req, res) => {
  try {
    const entries = await db.prepare(
      `SELECT * FROM finance_entries WHERE user_id = ? AND data_role = 'history' ORDER BY imported_date DESC LIMIT 200`
    ).all(req.userId);
    const byMonth = {};
    for (const e of entries) {
      const m = (e.imported_date || e.created_at || '').slice(0, 7);
      if (!byMonth[m]) byMonth[m] = { income: 0, expense: 0, count: 0 };
      if (e.type === 'income') byMonth[m].income += e.amount;
      else if (e.type === 'expense' && e.category !== 'transfers') byMonth[m].expense += e.amount;
      byMonth[m].count++;
    }
    res.json({ entries, byMonth });
  } catch (err) {
    console.error('[finance/history GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Finance: budgets ─────────────────────────────────────────────────────────

// Computed suggestions from historical average spend — deterministic math,
// no AI call needed. Only suggests for categories without a saved budget yet.
app.get('/api/finance/budgets/suggest', requireUser, async (req, res) => {
  try {
    const baselines = await db.prepare(
      `SELECT category, avg_weekly, sample_weeks FROM budget_baselines WHERE user_id = ? AND sample_weeks >= 2`
    ).all(req.userId);
    const existing = await db.prepare(`SELECT category FROM budgets WHERE user_id = ?`).all(req.userId);
    const existingCats = new Set(existing.map(b => b.category));

    const suggestions = baselines
      .filter(b => !existingCats.has(b.category))
      .map(b => ({
        category: b.category,
        suggestedMonthly: Math.round(b.avg_weekly * 4.33),
        basedOnWeeks: b.sample_weeks,
      }));

    res.json({ suggestions });
  } catch (err) {
    console.error('[budgets suggest] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// List budgets with this month's actual spend against each limit
app.get('/api/finance/budgets', requireUser, async (req, res) => {
  try {
    const budgets = await db.prepare(`SELECT category, monthly_limit, source FROM budgets WHERE user_id = ?`).all(req.userId);
    const monthStart = new Date().toISOString().slice(0, 7) + '-01';
    const spend = await db.prepare(
      `SELECT category, SUM(amount) as total FROM finance_entries
       WHERE type = 'expense' AND created_at >= ? AND user_id = ? AND category != 'transfers' GROUP BY category`
    ).all(monthStart, req.userId);
    const spendMap = Object.fromEntries(spend.map(s => [s.category, s.total]));

    const result = budgets.map(b => ({
      category: b.category,
      monthlyLimit: b.monthly_limit,
      source: b.source,
      spentThisMonth: spendMap[b.category] || 0,
      remaining: b.monthly_limit - (spendMap[b.category] || 0),
      percentUsed: Math.round(((spendMap[b.category] || 0) / b.monthly_limit) * 100),
    }));
    res.json({ budgets: result });
  } catch (err) {
    console.error('[budgets list] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Create or update a budget (manual set, or accepting a suggestion)
app.post('/api/finance/budgets', requireUser, async (req, res) => {
  const { category, monthlyLimit, source } = req.body;
  if (!category || !monthlyLimit || monthlyLimit <= 0) {
    return res.status(400).json({ error: 'category and a positive monthlyLimit are required' });
  }
  const now = new Date().toISOString();
  try {
    await db.prepare(`
      INSERT INTO budgets (user_id, category, monthly_limit, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, category) DO UPDATE SET monthly_limit = EXCLUDED.monthly_limit, source = EXCLUDED.source, updated_at = EXCLUDED.updated_at
    `).run(req.userId, category, parseFloat(monthlyLimit), source === 'suggested' ? 'suggested' : 'manual', now, now);
    res.json({ ok: true });
  } catch (err) {
    console.error('[budgets save] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/finance/budgets/:category', requireUser, async (req, res) => {
  try {
    await db.prepare(`DELETE FROM budgets WHERE user_id = ? AND category = ?`).run(req.userId, req.params.category);
    res.status(204).end();
  } catch (err) {
    console.error('[budgets delete] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Finance: bank settings (must be before :id routes) ──────────────────────

app.get('/api/finance/settings', requireUser, async (req, res) => {
  try {
    const prefix = `u${req.userId}_`;
    const rows = await db.prepare(`SELECT key, value FROM bank_settings WHERE key LIKE ?`).all(`${prefix}%`);
    const settings = Object.fromEntries(rows.map(r => [r.key.slice(prefix.length), r.value]));
    res.json(settings);
  } catch (err) {
    console.error('[finance settings GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/finance/settings', requireUser, async (req, res) => {
  const allowed = ['bank', 'last_four', 'last_imported', 'statement_name'];
  const upsert  = db.prepare(`INSERT INTO bank_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  try {
    for (const key of allowed) {
      if (req.body[key] !== undefined) await upsert.run(`u${req.userId}_${key}`, req.body[key]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[finance settings POST] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Finance: statement import (must be before :id routes) ───────────────────

// One-time sweep: re-categorises this user's already-imported transactions
// that are still sitting in 'general' — for data imported before AI
// categorisation existed. Safe to call more than once; already-categorised
// entries are left alone.
app.post('/api/finance/recategorize', requireUser, async (req, res) => {
  try {
    const stale = await db.prepare(
      `SELECT id, merchant FROM finance_entries WHERE user_id = ? AND category = 'general' AND merchant IS NOT NULL`
    ).all(req.userId);
    const merchants = [...new Set(stale.map(r => r.merchant))];
    if (!merchants.length) return res.json({ ok: true, recategorized: 0 });

    const resolved = await categoriseWithAI(merchants, req.userId);
    let count = 0;
    for (const row of stale) {
      const assigned = resolved[row.merchant];
      if (assigned && assigned !== 'general') {
        await db.prepare(`UPDATE finance_entries SET category = ? WHERE id = ? AND user_id = ?`).run(assigned, row.id, req.userId);
        count++;
      }
    }
    res.json({ ok: true, recategorized: count, totalChecked: stale.length });
  } catch (err) {
    console.error('[recategorize] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Re-run categorisation on ALL existing entries for this user using current rules
app.post('/api/finance/recategorize-all', requireUser, async (req, res) => {
  try {
    const force = req.body?.force === true;
    const entries = await db.prepare(
      force
        ? `SELECT id, note, merchant, type FROM finance_entries WHERE user_id = ? ORDER BY id DESC`
        : `SELECT id, note, merchant, type FROM finance_entries WHERE user_id = ? AND (category = 'general' OR category IS NULL) ORDER BY id DESC`
    ).all(req.userId);

    if (!entries.length) return res.json({ updated: 0 });

    const { SEED_RULES: seedRules, normaliseMerchant: normM } = require('./finance-import');

    let updated = 0;
    for (const e of entries) {
      const merchant = e.merchant || normM(e.note || '');
      if (!merchant) continue;

      let cat = null;

      const lower = merchant.toLowerCase();
      for (const rule of seedRules) {
        if (lower.includes(rule.pattern)) { cat = rule.category; break; }
      }

      if (cat) {
        await db.prepare(`UPDATE finance_entries SET category = ? WHERE id = ? AND user_id = ?`).run(cat, e.id, req.userId);
        updated++;
      }
    }

    res.json({ updated, total: entries.length });
  } catch (err) {
    console.error('[recategorize-all]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Quick sanity check for the AI categorisation pipeline — pass a few
// merchant strings, see exactly what comes back, without uploading a whole
// statement. Useful for iterating on the prompt or confirming a provider key
// is actually working.
app.post('/api/finance/debug-categorize', requireUser, async (req, res) => {
  const { merchants } = req.body;
  if (!Array.isArray(merchants) || !merchants.length)
    return res.status(400).json({ error: 'merchants: string[] required' });
  try {
    const normalised = merchants.map(m => normaliseMerchant(String(m)));
    const result = await categoriseWithAI(normalised, req.userId);
    res.json({
      providersConfigured: getProviderPlan().map(p => p.name),
      sent: normalised,
      result,
    });
  } catch (err) {
    console.error('[debug-categorize] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/finance/import/preview', requireUser, upload.single('statement'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file uploaded' });

  // Background job pattern — respond immediately with a job ID so Railway's
  // proxy timeout never kills a large multi-month PDF parse.
  const jobId = require('crypto').randomUUID();
  const now = new Date().toISOString();
  try {
    await db.prepare(
      `INSERT INTO import_jobs (id, user_id, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)`
    ).run(jobId, req.userId, now, now);
  } catch (err) {
    console.error('[import] failed to create job:', err.message);
    try { require('fs').unlinkSync(req.file.path); } catch {}
    return res.status(500).json({ error: 'could not start import job' });
  }

  // Respond immediately — client polls /api/finance/import/status/:jobId
  res.json({ jobId, status: 'pending' });

  // Parse in the background — runs after response is sent
  setImmediate(async () => {
    try {
      const { transactions: parsed, stats, bank, period, warnings, reconciled, source } = await parseStatementFile(req.file.path, req.userId);
      const deduped = await deduplicateTransactions(parsed, req.userId);
      let replaceCount = 0;
      if (period?.from && period?.to) {
        replaceCount = await countEntriesInPeriod(req.userId, period.from, period.to);
      }
      const result = JSON.stringify({
        transactions: deduped,
        totalParsed: parsed.length,
        duplicatesSkipped: parsed.length - deduped.length,
        categorisation: stats,
        bank: bank || null,
        period: period || null,
        replaceCount,
        warnings: warnings || [],
        reconciled: reconciled == null ? null : reconciled,
        source: source || 'csv',
      });
      await db.prepare(
        `UPDATE import_jobs SET status='done', result=?, updated_at=? WHERE id=?`
      ).run(result, new Date().toISOString(), jobId);
    } catch (err) {
      console.error('[import] background parse failed:', err.message);
      try { require('fs').unlinkSync(req.file.path); } catch {}
      await db.prepare(
        `UPDATE import_jobs SET status='error', error=?, updated_at=? WHERE id=?`
      ).run(err.message, new Date().toISOString(), jobId).catch(() => {});
    }
  });
});

// Poll endpoint — client checks this after receiving a jobId from preview
app.get('/api/finance/import/status/:jobId', requireUser, async (req, res) => {
  try {
    const job = await db.prepare(
      `SELECT status, result, error FROM import_jobs WHERE id = ? AND user_id = ?`
    ).get(req.params.jobId, req.userId);
    if (!job) return res.status(404).json({ error: 'job not found' });
    if (job.status === 'done') {
      return res.json({ status: 'done', data: JSON.parse(job.result) });
    }
    if (job.status === 'error') {
      return res.status(422).json({ status: 'error', error: job.error });
    }
    res.json({ status: 'pending' });
  } catch (err) {
    console.error('[import status] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/finance/import/commit', requireUser, enforceQuota('statement_import'), async (req, res) => {
  const { transactions, replace, period } = req.body;
  if (!Array.isArray(transactions) || transactions.length === 0)
    return res.status(400).json({ error: 'no transactions to commit' });

  // coerce amount to number — frontend JSON round-trip can turn floats into strings
  const valid = transactions
    .map(t => ({ ...t, amount: parseFloat(t.amount) }))
    .filter(t => t.importedDate && !isNaN(t.amount) && t.amount > 0 && t.type);

  if (valid.length === 0) {
    sendMessage('✅ statement received — all transactions were already recorded, nothing new to import.', req.userId).catch(() => {});
    return res.status(400).json({ error: 'no valid transactions after validation' });
  }

  // Replace mode: wipe the statement's date range first, then insert fresh.
  // Requires period.from and period.to so we never blindly delete everything.
  const useReplace = replace === true && period?.from && period?.to;

  try {
    let replaced = 0;
    if (useReplace) {
      replaced = await countEntriesInPeriod(req.userId, period.from, period.to);
      await replaceAndCommitTransactions(valid, req.userId, period.from, period.to);
    } else {
      await commitTransactions(valid, req.userId);
    }

    // Fire the fuller (DB-backed) pattern surfacing asynchronously for
    // Telegram — do not block the response on it.
    surfaceImportPatterns(valid, req.userId).catch(err =>
      console.error('[import] pattern surfacing failed:', err.message)
    );

    const insight = buildImportSummary(valid);
    res.json({ committed: valid.length, replaced, insight });
  } catch (err) {
    console.error('[import] commit failed:', err.message, err.stack);
    res.status(500).json({ error: err.message });
  }
});

// ─── Recurring charges ────────────────────────────────────────────────────────
app.get('/api/finance/recurring', requireUser, async (req, res) => {
  try {
    const items = await detectRecurring(req.userId);
    res.json({ recurring: items });
  } catch (err) {
    console.error('[recurring] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Search: tasks + finance entries ──────────────────────────────────────────
app.get('/api/search', requireUser, async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q || q.length < 2) return res.json({ tasks: [], finance: [] });
  const like = `%${q}%`;
  try {
    const tasks = await db.prepare(
      `SELECT id, title, notes, priority, status, remind_at, due_at FROM tasks
       WHERE user_id = ? AND (title LIKE ? OR notes LIKE ?) AND status = 'open'
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC
       LIMIT 8`
    ).all(req.userId, like, like);

    const finance = await db.prepare(
      `SELECT id, type, amount, category, note, merchant, imported_date, created_at, source
       FROM finance_entries
       WHERE user_id = ? AND (note LIKE ? OR merchant LIKE ? OR category LIKE ?)
       ORDER BY COALESCE(imported_date, created_at) DESC
       LIMIT 8`
    ).all(req.userId, like, like, like);

    res.json({ tasks, finance });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Financial patterns: month-by-month analysis ───────────────────────────────
app.get('/api/finance/patterns', requireUser, async (req, res) => {
  try {
    const rows = await db.prepare(
      `SELECT
         SUBSTR(COALESCE(imported_date, created_at), 1, 7) AS month,
         type, category, SUM(amount) AS total, COUNT(*) AS count
       FROM finance_entries
       WHERE user_id = ? AND category != 'transfers'
       GROUP BY month, type, category
       ORDER BY month DESC`
    ).all(req.userId);

    if (!rows.length) return res.json({ months: [], patterns: [], summary: null });

    const byMonth = {};
    for (const r of rows) {
      if (!byMonth[r.month]) byMonth[r.month] = { income: 0, expense: 0, categories: {} };
      if (r.type === 'income') byMonth[r.month].income += r.total;
      if (r.type === 'expense') {
        byMonth[r.month].expense += r.total;
        if (!byMonth[r.month].categories[r.category]) byMonth[r.month].categories[r.category] = 0;
        byMonth[r.month].categories[r.category] += r.total;
      }
    }

    const months = Object.entries(byMonth)
      .sort(([a],[b]) => a < b ? 1 : -1)
      .slice(0, 12)
      .map(([month, data]) => ({
        month,
        income: Math.round(data.income * 100) / 100,
        expense: Math.round(data.expense * 100) / 100,
        net: Math.round((data.income - data.expense) * 100) / 100,
        categories: data.categories,
      }));

    const patterns = [];
    if (months.length >= 3) {
      const allCats = new Set(months.flatMap(m => Object.keys(m.categories)));
      for (const cat of allCats) {
        const vals = months.slice(0, 3).map(m => m.categories[cat] || 0);
        const avg = vals.reduce((a,b)=>a+b,0)/vals.length;
        if (avg < 20) continue;
        const trend = vals[0] > vals[1] && vals[1] > vals[2] ? 'up'
                    : vals[0] < vals[1] && vals[1] < vals[2] ? 'down' : 'stable';
        const pct = vals[2] > 0 ? Math.round((vals[0] - vals[2]) / vals[2] * 100) : 0;
        if (Math.abs(pct) >= 15) patterns.push({ category: cat, trend, pct, avg: Math.round(avg) });
      }
    }

    const allMonths = months.filter(m => m.expense > 0);
    const avgIncome  = allMonths.length ? allMonths.reduce((s,m)=>s+m.income,0)/allMonths.length : 0;
    const avgExpense = allMonths.length ? allMonths.reduce((s,m)=>s+m.expense,0)/allMonths.length : 0;
    const bestMonth  = allMonths.length ? allMonths.reduce((b,m)=>m.net>b.net?m:b) : null;
    const worstMonth = allMonths.length ? allMonths.reduce((b,m)=>m.net<b.net?m:b) : null;

    res.json({
      months,
      patterns: patterns.sort((a,b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 5),
      summary: {
        avgIncome:  Math.round(avgIncome),
        avgExpense: Math.round(avgExpense),
        avgNet:     Math.round(avgIncome - avgExpense),
        bestMonth:  bestMonth?.month || null,
        worstMonth: worstMonth?.month || null,
        monthsAnalysed: allMonths.length,
      }
    });
  } catch (err) {
    console.error('[patterns]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Finance: :id routes ──────────────────────────────────────────────────────

app.patch('/api/finance/:id/category', requireUser, async (req, res) => {
  const { category } = req.body;
  if (!category) return res.status(400).json({ error: 'category required' });
  try {
    const entry = await db.prepare(`SELECT * FROM finance_entries WHERE id = ? AND user_id = ?`).get(req.params.id, req.userId);
    if (!entry) return res.status(404).json({ error: 'not found' });
    await db.prepare(`UPDATE finance_entries SET category = ? WHERE id = ? AND user_id = ?`).run(category, req.params.id, req.userId);
    let retroactive = 0;
    if (entry.merchant) {
      await learnMerchantCategory(entry.merchant, category, req.userId);
      // A correction on one entry means every OTHER existing entry with the
      // exact same merchant was almost certainly categorised the same
      // (wrong) way too — fix those now instead of only from here forward.
      const result = await db.prepare(
        `UPDATE finance_entries SET category = ? WHERE merchant = ? AND user_id = ? AND id != ? AND category != ?`
      ).run(category, entry.merchant, req.userId, req.params.id, category);
      retroactive = result.changes || result.rowCount || 0;
    }
    res.json({ ok: true, learned: !!entry.merchant, retroactive });
  } catch (err) {
    console.error('[finance category PATCH] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Edit a finance entry (amount, note, type, date)
app.patch('/api/finance/:id', requireUser, async (req, res) => {
  const { amount, note, type, imported_date } = req.body || {};
  const id = req.params.id;
  try {
    const entry = await db.prepare(`SELECT * FROM finance_entries WHERE id = ? AND user_id = ?`).get(id, req.userId);
    if (!entry) return res.status(404).json({ error: 'not found' });

    const updated = {
      amount:        amount !== undefined ? parseFloat(amount) : entry.amount,
      note:          note   !== undefined ? (note.trim() || null) : entry.note,
      type:          type   !== undefined && ['income','expense'].includes(type) ? type : entry.type,
      imported_date: imported_date !== undefined ? (imported_date || null) : entry.imported_date,
    };

    if (isNaN(updated.amount) || updated.amount <= 0)
      return res.status(400).json({ error: 'invalid amount' });

    await db.prepare(
      `UPDATE finance_entries SET amount=?, note=?, type=?, imported_date=? WHERE id=? AND user_id=?`
    ).run(updated.amount, updated.note, updated.type, updated.imported_date, id, req.userId);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/finance/:id', requireUser, async (req, res) => {
  try {
    await db.prepare(`DELETE FROM finance_entries WHERE id = ? AND user_id = ?`).run(req.params.id, req.userId);
    res.status(204).end();
  } catch (err) {
    console.error('[finance DELETE] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Voice transcription (Whisper via Groq) ───────────────────────────────────

app.post('/api/transcribe', requireUser, enforceQuota('transcribe'), upload.single('audio'), async (req, res) => {
  if (!process.env.GROQ_API_KEY) {
    return res.status(503).json({ error: 'GROQ_API_KEY not set' });
  }
  if (!req.file) return res.status(400).json({ error: 'no audio uploaded' });

  const fs = require('fs');
  try {
    const buffer = fs.readFileSync(req.file.path);
    const form = new FormData();
    const mt = (req.file.mimetype || 'audio/webm').toLowerCase();
    const ext = /mp4|aac|m4a/.test(mt) ? 'm4a' : mt.includes('ogg') ? 'ogg' : mt.includes('wav') ? 'wav' : 'webm';
    form.append('file', new Blob([buffer], { type: mt.split(';')[0] }), `audio.${ext}`);
    form.append('model', 'whisper-large-v3-turbo');
    form.append('language', 'en');

    const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
      body: form,
    });

    if (!groqRes.ok) {
      const errText = await groqRes.text();
      console.error('[transcribe] Groq error:', groqRes.status, errText);
      return res.status(502).json({ error: 'transcription failed' });
    }

    const data = await groqRes.json();
    res.json({ text: (data.text || '').trim() });
  } catch (err) {
    console.error('[transcribe] error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    fs.unlink(req.file.path, () => {}); // best-effort cleanup, mirrors finance import behaviour
  }
});

// ─── Context-aware speech (Gemini TTS, browser speech fallback) ───────────────

function pcmToWavBase64(base64Pcm, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const pcm = Buffer.from(base64Pcm, 'base64');
  const blockAlign = channels * bitsPerSample / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString('base64');
}

// ─── TTS voice setting ──────────────────────────────────────────────────────
// Gemini's documented prebuilt TTS voices. Curated to a manageable set for
// the picker; server-side validation stays a little more permissive in case
// Google adds new ones before this list gets updated.
const GEMINI_TTS_VOICES = [
  { id: 'Charon',  label: 'Charon — deep, informative' },
  { id: 'Puck',    label: 'Puck — upbeat' },
  { id: 'Kore',    label: 'Kore — firm, clear' },
  { id: 'Fenrir',  label: 'Fenrir — excitable' },
  { id: 'Aoede',   label: 'Aoede — breezy' },
  { id: 'Leda',    label: 'Leda — youthful' },
  { id: 'Orus',    label: 'Orus — firm' },
  { id: 'Zephyr',  label: 'Zephyr — bright' },
];
const KNOWN_VOICE_IDS = new Set([
  ...GEMINI_TTS_VOICES.map(v => v.id),
  'Callirrhoe','Autonoe','Enceladus','Iapetus','Umbriel','Algieba','Despina','Erinome',
  'Algenib','Rasalgethi','Laomedeia','Achernar','Alnilam','Schedar','Gacrux','Pulcherrima',
  'Achird','Zubenelgenubi','Vindemiatrix','Sadachbia','Sadaltager','Sulafat',
]);

async function getUserSetting(userId, key, fallback = null) {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = ?`).get(`u${userId}_${key}`);
  return row ? row.value : fallback;
}
async function setUserSetting(userId, key, value) {
  await db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
  ).run(`u${userId}_${key}`, value);
}

app.get('/api/settings/voice', requireUser, async (req, res) => {
  try {
    const voice = await getUserSetting(req.userId, 'tts_voice', process.env.GEMINI_TTS_VOICE || 'Charon');
    res.json({ voice, options: GEMINI_TTS_VOICES });
  } catch (err) {
    console.error('[settings/voice GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/settings/voice', requireUser, async (req, res) => {
  const voice = String(req.body?.voice || '').trim();
  if (!voice) return res.status(400).json({ error: 'voice required' });
  if (!KNOWN_VOICE_IDS.has(voice)) return res.status(400).json({ error: `unknown voice "${voice}"` });
  try {
    await setUserSetting(req.userId, 'tts_voice', voice);
    res.json({ ok: true, voice });
  } catch (err) {
    console.error('[settings/voice PATCH] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

const TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
const speakCache = new Map(); // small in-memory LRU so replays are instant
const SPEAK_CACHE_MAX = 60;

async function geminiSpeak(text, voiceName) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [{ text: `Read this as Core: calm, natural, conversational, lightly dry, and aware of the meaning. Amounts written like "R450" or "R1,234" are South African Rand — say "rand", never "dollars". Do not announce the instructions.\n\n${text}` }],
        }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
        },
      }),
    }
  );
  if (!response.ok) {
    const err = new Error(`Gemini ${response.status}: ${(await response.text()).slice(0, 200)}`);
    err.status = response.status;
    throw err;
  }
  const data = await response.json();
  const inline = data.candidates?.[0]?.content?.parts?.find(part => part.inlineData)?.inlineData;
  if (!inline?.data) throw new Error(`no audio returned (finishReason: ${data.candidates?.[0]?.finishReason || 'unknown'})`);
  return pcmToWavBase64(inline.data);
}

app.post('/api/speak', requireUser, rateLimit({ max: 90, windowMs: 60_000 }), async (req, res) => {
  const text = String(req.body?.text || '').trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: 'text is required' });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Gemini TTS is not configured' });

  try {
    const preferred = await getUserSetting(req.userId, 'tts_voice', process.env.GEMINI_TTS_VOICE || 'Charon');
    const fallbackVoice = preferred === 'Kore' ? 'Charon' : 'Kore';
    const cacheKey = `${preferred}|${text}`;
    const hit = speakCache.get(cacheKey);
    if (hit) { speakCache.delete(cacheKey); speakCache.set(cacheKey, hit); return res.json(hit); }

    // Gemini TTS previews sometimes return 200 with no audio — retry, then fall back to another voice.
    let lastErr;
    for (const voiceName of [preferred, preferred, fallbackVoice]) {
      try {
        const payload = { audio: await geminiSpeak(text, voiceName), mimeType: 'audio/wav', voice: voiceName };
        if (voiceName === preferred) {
          speakCache.set(cacheKey, payload);
          if (speakCache.size > SPEAK_CACHE_MAX) speakCache.delete(speakCache.keys().next().value);
        }
        return res.json(payload);
      } catch (err) {
        lastErr = err;
        console.warn(`[speak] ${voiceName} failed:`, err.message);
        if (err.status === 401 || err.status === 403) break;
        if (err.status === 429) await new Promise(r => setTimeout(r, 600));
      }
    }
    throw lastErr;
  } catch (err) {
    console.error('[speak] Gemini TTS failed:', err.message);
    res.status(502).json({ error: 'Gemini TTS unavailable', detail: err.message });
  }
});

// ─── Weather (Open-Meteo, no API key needed) ─────────────────────────────────

const { getUserWeather, invalidateWeatherCache } = require('./weather');

app.post('/api/location', requireUser, async (req, res) => {
  const lat = Number(req.body?.lat), lon = Number(req.body?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'lat/lon required' });
  try {
    await setUserSetting(req.userId, 'weather_lat', String(lat));
    await setUserSetting(req.userId, 'weather_lon', String(lon));
    invalidateWeatherCache(req.userId);
    res.json({ ok: true });
  } catch (err) {
    console.error('[location POST] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/weather', requireUser, async (req, res) => {
  try {
    const data = await getUserWeather(req.userId);
    if (!data) return res.status(404).json({ error: 'no location saved yet' });
    res.json(data);
  } catch (err) {
    console.error('[weather GET] error:', err.message);
    res.status(502).json({ error: 'weather unavailable' });
  }
});

// ─── Proactive nudge ────────────────────────────────────────────────────────

const { computeNudge, dismissNudge } = require('./nudges');

app.get('/api/nudge', requireUser, async (req, res) => {
  try {
    const nudge = await computeNudge(req.userId);
    res.json({ nudge });
  } catch (err) {
    console.error('[nudge GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/nudge/dismiss', requireUser, async (req, res) => {
  try {
    await dismissNudge(req.userId);
    res.json({ ok: true });
  } catch (err) {
    console.error('[nudge dismiss] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Status ───────────────────────────────────────────────────────────────────

app.get('/api/status', requireUser, async (req, res) => {
  try {
    const u = await db.prepare(`SELECT telegram_chat_id FROM users WHERE id = ?`).get(req.userId);
    res.json({ telegramLinked: !!u?.telegram_chat_id });
  } catch (err) {
    console.error('[status GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Context (for chat empty state) ───────────────────────────────────────────

app.get('/api/context', requireUser, async (req, res) => {
  try {
    const openRow  = await db.prepare(`SELECT COUNT(*) as n FROM tasks WHERE status = 'open' AND user_id = ?`).get(req.userId);
    const highRow  = await db.prepare(`SELECT COUNT(*) as n FROM tasks WHERE status = 'open' AND priority = 'high' AND user_id = ?`).get(req.userId);
    const openCount = openRow.n;
    const highCount = highRow.n;

    const month = new Date().toISOString().slice(0, 7);
    const finRows = await db.prepare(
      `SELECT type, SUM(amount) as total FROM finance_entries WHERE created_at >= ? AND user_id = ? AND category != 'transfers' GROUP BY type`
    ).all(`${month}-01`, req.userId);
    const income  = finRows.find(r => r.type === 'income')?.total  || 0;
    const expense = finRows.find(r => r.type === 'expense')?.total || 0;

    // most recent high priority task title, if any
    const urgent = await db.prepare(
      `SELECT title FROM tasks WHERE status = 'open' AND priority = 'high' AND user_id = ? ORDER BY created_at DESC LIMIT 1`
    ).get(req.userId);

    // completion history — computed in JS so it works identically on SQLite + Postgres
    const doneRows = await db.prepare(
      `SELECT last_touched_at FROM tasks WHERE status = 'done' AND user_id = ? ORDER BY last_touched_at DESC LIMIT 300`
    ).all(req.userId);
    const doneDates = new Set(doneRows.map(r => r.last_touched_at.slice(0, 10)));
    const todayKey  = new Date().toISOString().slice(0, 10);
    const doneToday = doneRows.filter(r => r.last_touched_at.slice(0, 10) === todayKey).length;

    const last7 = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      last7.push(doneDates.has(d.toISOString().slice(0, 10)));
    }
    // grace period: if today has nothing done yet, count from yesterday so the
    // streak doesn't zero out before the day's actually over
    let streakDays = 0;
    const startOffset = doneDates.has(todayKey) ? 0 : 1;
    for (let i = startOffset; ; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      if (doneDates.has(d.toISOString().slice(0, 10))) streakDays++;
      else break;
    }

    res.json({
      openCount,
      highCount,
      financeNet: income - expense,
      urgentTask: urgent ? urgent.title : null,
      doneToday,
      last7,
      streakDays,
    });
  } catch (err) {
    console.error('[context GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Heatmap (contribution-style, last 12 weeks) ──────────────────────────────

app.get('/api/heatmap', requireUser, async (req, res) => {
  try {
    const days = 84;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (days - 1));
    cutoff.setHours(0, 0, 0, 0);
    const rows = await db.prepare(
      `SELECT last_touched_at FROM tasks WHERE status = 'done' AND last_touched_at >= ? AND user_id = ?`
    ).all(cutoff.toISOString(), req.userId);
    const counts = {};
    rows.forEach(r => {
      const key = r.last_touched_at.slice(0, 10);
      counts[key] = (counts[key] || 0) + 1;
    });
    const cells = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      cells.push({ date: key, count: counts[key] || 0 });
    }
    res.json({ days: cells });
  } catch (err) {
    console.error('[heatmap GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Profile ──────────────────────────────────────────────────────────────────

app.get('/api/profile', requireUser, async (req, res) => {
  try {
    const row = await db.prepare(`SELECT profile_text FROM users WHERE id = ?`).get(req.userId);
    res.json({ content: row?.profile_text || '' });
  } catch (err) {
    console.error('[profile GET] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/profile', requireUser, async (req, res) => {
  const { content } = req.body;
  if (typeof content !== 'string') return res.status(400).json({ error: 'content required' });
  try {
    await db.prepare(`UPDATE users SET profile_text = ? WHERE id = ?`).run(content, req.userId);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Telegram account linking (per user) ──────────────────────────────────────

app.post('/api/telegram/link-code', requireUser, async (req, res) => {
  try {
    const botName = await ensureBotUsername();
    if (!botName) {
      return res.status(503).json({ error: 'telegram bot isn\'t connected on the server right now — try again in a moment' });
    }
    const code = require('crypto').randomBytes(8).toString('hex');
    await db.prepare(`UPDATE users SET telegram_link_code = ? WHERE id = ?`).run(code, req.userId);
    res.json({ code, url: `https://t.me/${botName}?start=${code}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/telegram/status', requireUser, async (req, res) => {
  const u = await db.prepare(`SELECT telegram_chat_id FROM users WHERE id = ?`).get(req.userId);
  res.json({ linked: !!u?.telegram_chat_id });
});

app.post('/api/telegram/unlink', requireUser, async (req, res) => {
  await db.prepare(`UPDATE users SET telegram_chat_id = NULL WHERE id = ?`).run(req.userId);
  res.json({ ok: true });
});

// ─── Web Push ───────────────────────────────────────────────────────────────

app.get('/api/push/vapid-public-key', (req, res) => {
  const key = getPushPublicKey();
  if (!key) return res.status(503).json({ error: 'push not configured' });
  res.json({ key });
});

app.post('/api/push/subscribe', requireUser, async (req, res) => {
  try {
    await savePushSubscription(req.userId, req.body?.subscription);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/push/unsubscribe', requireUser, async (req, res) => {
  try {
    await removePushSubscription(req.userId, req.body?.endpoint);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Check whether this specific device still has an active push subscription
// on the server. The client calls this on load to detect silently-expired
// subscriptions and prompt the user to re-enable push.
app.post('/api/push/check-subscription', requireUser, async (req, res) => {
  try {
    const { endpoint } = req.body || {};
    if (!endpoint) return res.json({ active: false });
    const row = await db.prepare(
      `SELECT id FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`
    ).get(req.userId, endpoint);
    res.json({ active: !!row });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Notification preferences (channel + escalation timing) ─────────────────

app.get('/api/notifications/preferences', requireUser, async (req, res) => {
  try {
    const row = await db.prepare(
      `SELECT notification_channel, escalation_prefs, morning_brief_enabled, morning_brief_hour FROM users WHERE id = ?`
    ).get(req.userId);
    let escalation = null;
    try { escalation = row?.escalation_prefs ? JSON.parse(row.escalation_prefs) : null; } catch {}
    res.json({
      channel: row?.notification_channel || 'telegram',
      escalation: escalation || { high: [5, 15, 60], normal: [60], low: [4320] },
      morningBrief: !!(row?.morning_brief_enabled),
      morningBriefHour: row?.morning_brief_hour ?? 5,  // UTC hour, default 5 = 07:00 SAST
      pushConfigured: !!getPushPublicKey(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/preferences', requireUser, async (req, res) => {
  try {
    const { channel, escalation, morningBrief, morningBriefHour } = req.body || {};
    if (channel && !['telegram', 'push', 'both', 'none'].includes(channel)) {
      return res.status(400).json({ error: 'invalid channel' });
    }
    if (morningBriefHour !== undefined) {
      const h = parseInt(morningBriefHour, 10);
      if (isNaN(h) || h < 0 || h > 23) return res.status(400).json({ error: 'morningBriefHour must be 0–23 (UTC)' });
    }
    // Clamp every tier's minutes to something sane so a typo can't set someone
    // up for a ping every 0 minutes forever, or effectively disable escalation
    // via a huge number that overflows a Date.
    function clampTier(arr, fallback) {
      if (!Array.isArray(arr) || !arr.length) return fallback;
      return arr.slice(0, 6).map(n => Math.min(10080, Math.max(1, parseInt(n, 10) || fallback[0])));
    }
    let escalationJson;
    if (escalation) {
      escalationJson = JSON.stringify({
        high:   clampTier(escalation.high,   [5, 15, 60]),
        normal: clampTier(escalation.normal, [60]),
        low:    clampTier(escalation.low,    [4320]),
      });
    }

    const sets = [];
    const vals = [];
    if (channel)                      { sets.push('notification_channel = ?'); vals.push(channel); }
    if (escalationJson)               { sets.push('escalation_prefs = ?');     vals.push(escalationJson); }
    if (morningBrief !== undefined)   { sets.push('morning_brief_enabled = ?'); vals.push(morningBrief ? 1 : 0); }
    if (morningBriefHour !== undefined) { sets.push('morning_brief_hour = ?'); vals.push(parseInt(morningBriefHour, 10)); }
    if (!sets.length) return res.json({ ok: true });

    vals.push(req.userId);
    await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POPIA: right of access (s23) — full data export ─────────────────────────

app.get('/api/account/export', requireUser, async (req, res) => {
  try {
    const [user, tasks, finance, chat, usage] = await Promise.all([
      db.prepare(`SELECT id, email, name, created_at, profile_text, plan FROM users WHERE id = ?`).get(req.userId),
      db.prepare(`SELECT * FROM tasks WHERE user_id = ?`).all(req.userId),
      db.prepare(`SELECT * FROM finance_entries WHERE user_id = ?`).all(req.userId),
      db.prepare(`SELECT role, content, created_at FROM chat_history WHERE chat_id = ?`).all(`web-${req.userId}`),
      db.prepare(`SELECT kind, created_at FROM usage_events WHERE user_id = ?`).all(req.userId),
    ]);
    res.set('Content-Disposition', `attachment; filename="aya-core-pa-export-${req.userId}.json"`);
    res.json({ exportedAt: new Date().toISOString(), user, tasks, finance, chat, usage });
  } catch (err) {
    console.error('[export] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POPIA: right to deletion (s24) — hard delete, requires password ─────────

app.delete('/api/account', requireUser, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'password required to confirm deletion' });
  try {
    const { verifyPassword } = require('./auth');
    const user = await db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.userId);
    if (!user || !verifyPassword(password, user.password_hash, user.password_salt)) {
      return res.status(401).json({ error: 'password incorrect' });
    }
    await db.prepare(`DELETE FROM tasks WHERE user_id = ?`).run(req.userId);
    await db.prepare(`DELETE FROM finance_entries WHERE user_id = ?`).run(req.userId);
    await db.prepare(`DELETE FROM merchant_category_map WHERE user_id = ?`).run(req.userId);
    await db.prepare(`DELETE FROM engagement_events WHERE user_id = ?`).run(req.userId);
    await db.prepare(`DELETE FROM usage_events WHERE user_id = ?`).run(req.userId);
    await db.prepare(`DELETE FROM chat_history WHERE chat_id = ?`).run(`web-${req.userId}`);
    await db.prepare(`DELETE FROM bank_settings WHERE key LIKE ?`).run(`u${req.userId}_%`);
    await db.prepare(`DELETE FROM vis_context WHERE user_id = ?`).run(req.userId).catch(() => {});
    await db.prepare(`DELETE FROM users WHERE id = ?`).run(req.userId);
    res.clearCookie('pa_session');
    res.json({ ok: true, deleted: true });
  } catch (err) {
    console.error('[account delete] failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Vis context (owner-only) ─────────────────────────────────────────────────

const { isOwner: visIsOwner, getVisContext, upsertVisContext } = require('./vis');

app.get('/api/vis/context', requireUser, async (req, res) => {
  try {
    if (!(await visIsOwner(req.userId))) return res.status(403).json({ error: 'owner only' });
    const ctx = await getVisContext(req.userId);
    res.json(ctx || {});
  } catch (err) {
    console.error('[vis context GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/vis/context', requireUser, async (req, res) => {
  try {
    if (!(await visIsOwner(req.userId))) return res.status(403).json({ error: 'owner only' });
    const allowed = [
      'identity', 'projects', 'cognitive_style', 'communication_style',
      'sensory_preferences', 'creative_philosophy', 'quality_bar',
      'life_context', 'open_loops',
    ];
    const sections = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) {
        sections[key] = typeof req.body[key] === 'string' ? req.body[key].trim() || null : null;
      }
    }
    if (!Object.keys(sections).length) return res.status(400).json({ error: 'no valid fields provided' });
    await upsertVisContext(req.userId, sections);
    const updated = await getVisContext(req.userId);
    res.json(updated || {});
  } catch (err) {
    console.error('[vis context PATCH] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Vis: life anchors (owner-only) ────────────────────────────────────────────

app.get('/api/vis/anchors', requireUser, async (req, res) => {
  try {
    if (!(await visIsOwner(req.userId))) return res.status(403).json({ error: 'owner only' });
    const anchors = await db.prepare(
      `SELECT * FROM life_anchors WHERE user_id = ? ORDER BY day_of_week ASC NULLS LAST, date ASC NULLS LAST`
    ).all(req.userId);
    res.json(anchors);
  } catch (err) {
    console.error('[vis anchors GET] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/vis/anchors', requireUser, async (req, res) => {
  try {
    if (!(await visIsOwner(req.userId))) return res.status(403).json({ error: 'owner only' });
    const { title, anchor_type, day_of_week, start_time, end_time, date, notes } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ error: 'title is required' });
    const now = new Date().toISOString();
    const result = await db.prepare(
      `INSERT INTO life_anchors (user_id, title, anchor_type, day_of_week, start_time, end_time, date, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      req.userId,
      title.trim(),
      anchor_type || 'recurring',
      day_of_week != null ? parseInt(day_of_week, 10) : null,
      start_time || null,
      end_time || null,
      date || null,
      notes || null,
      now
    );
    const row = await db.prepare(`SELECT * FROM life_anchors WHERE id = ?`).get(result.lastInsertRowid);
    res.status(201).json(row);
  } catch (err) {
    console.error('[vis anchors POST] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/vis/anchors/:id', requireUser, async (req, res) => {
  try {
    if (!(await visIsOwner(req.userId))) return res.status(403).json({ error: 'owner only' });
    await db.prepare(`DELETE FROM life_anchors WHERE id = ? AND user_id = ?`).run(req.params.id, req.userId);
    res.status(204).end();
  } catch (err) {
    console.error('[vis anchors DELETE] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Chat (Claude reasoning) ──────────────────────────────────────────────────

registerChatRoutes(app); registerCalendarRoutes(app); registerItineraryRoutes(app); registerTaskAiRoutes(app);

// ─── Boot ─────────────────────────────────────────────────────────────────────

const { setupWebhook } = require('./telegram');
const { logProviderStatus } = require('./ai-providers');

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`[server] running on port ${PORT}`);
  logProviderStatus();
  initBot();
  await setupWebhook(app);
  startScheduler();
  db.ready.then(() => seedOwnerContext(process.env.OWNER_EMAIL)).catch(err =>
    console.error('[vis] seed failed:', err.message)
  );
});