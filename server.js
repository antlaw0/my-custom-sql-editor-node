// sql_tool_server.js
// Dedicated local server for running SQL against SQLite DB files.
// Node 18+ is required (uses global fetch).
//
// Usage: npm install && npm start
// Server serves UI from ./public and exposes POST /api/run-sql

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');
const tmp = require('tmp');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 3001;

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

/**
 * Get a usable file path for the database URL.
 * - If url looks like file:// or local path and exists -> return the local path (do NOT copy).
 * - If url is http(s) -> fetch & write to temp file, return temp path and a cleanup callback.
 * - Returns { path, cleanup } where cleanup is optional async fn to remove temp file.
 */
async function prepareDatabase(dbUrl) {
  if (!dbUrl || typeof dbUrl !== 'string') {
    throw new Error('No database URL provided.');
  }

  const trimmed = dbUrl.trim();

  // file:// scheme
  if (/^file:\/\//i.test(trimmed)) {
    // Node's URL parsing
    try {
      const url = new URL(trimmed);
      const localPath = url.pathname;
      if (!fs.existsSync(localPath)) throw new Error(`File not found: ${localPath}`);
      return { path: localPath, cleanup: null, isTemp: false };
    } catch (err) {
      throw new Error('Invalid file:// URL or file not found.');
    }
  }

  // local paths (absolute or relative)
  // if it looks like a local path and exists, use it directly
  if (fs.existsSync(trimmed)) {
    const absolute = path.resolve(trimmed);
    return { path: absolute, cleanup: null, isTemp: false };
  }

  // http(s) fetch: download into a tmp file
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const res = await fetch(trimmed);
      if (!res.ok) throw new Error(`Failed to fetch remote DB: ${res.status} ${res.statusText}`);
      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const tmpFile = tmp.fileSync({ prefix: 'sqltool-db-', postfix: '.sqlite' });
      fs.writeFileSync(tmpFile.name, buffer);
      const cleanup = () => {
        try { tmpFile.removeCallback(); } catch(e) {}
      };
      return { path: tmpFile.name, cleanup, isTemp: true };
    } catch (err) {
      throw new Error(`Error fetching remote DB: ${err.message}`);
    }
  }

  throw new Error('Database URL not recognized. Provide a valid local path, file:// URL, or http(s) URL.');
}

/**
 * Decide if SQL is a "read" query (returns rows) or not.
 * Treat SELECT, PRAGMA, WITH as read-like.
 */
function isReadQuery(sql) {
  if (!sql) return false;
  return /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql);
}

app.post('/api/run-sql', async (req, res) => {
  const { dbUrl, sql } = req.body || {};

  if (!dbUrl || !sql) {
    return res.status(400).json({ ok: false, error: 'Both dbUrl and sql fields are required.' });
  }

  let dbPrep;
  try {
    dbPrep = await prepareDatabase(dbUrl);
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }

  const dbPath = dbPrep.path;
  const cleanup = dbPrep.cleanup;

  // Open DB. We open readwrite so that inserts/updates work; if opening fails, return error.
  let db;
  try {
    db = new sqlite3.Database(dbPath, sqlite3.OPEN_READWRITE, (err) => {
      // if opening error, it will be handled below after trying to use db
    });
  } catch (err) {
    if (cleanup) try { await cleanup(); } catch(e) {}
    return res.status(500).json({ ok: false, error: 'Failed to open database: ' + (err.message || err) });
  }

  // promisify needed operations manually
  function allAsync(sqlText) {
    return new Promise((resolve, reject) => {
      db.all(sqlText, (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    });
  }

  function runAsyncSingle(sqlText) {
    return new Promise((resolve, reject) => {
      // db.run provides 'this' with changes; use function callback to access it.
      db.run(sqlText, function (err) {
        if (err) return reject(err);
        // `this` refers to the Statement
        resolve({ changes: this && typeof this.changes === 'number' ? this.changes : null, lastID: this && this.lastID ? this.lastID : null });
      });
    });
  }

  function execAsync(sqlText) {
    return new Promise((resolve, reject) => {
      db.exec(sqlText, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  // Run the query
  try {
    if (isReadQuery(sql)) {
      const rows = await allAsync(sql);
      // determine columns from first row if present
      const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
      res.json({ ok: true, type: 'rows', columns, rows });
    } else {
      // Non-read: attempt to detect whether it's a single statement (no semicolons except maybe trailing)
      const semicolons = (sql.match(/;/g) || []).length;
      // If single statement (or none) use run to retrieve change counts; otherwise use exec.
      if (semicolons <= 1) {
        const result = await runAsyncSingle(sql);
        res.json({ ok: true, type: 'run', message: 'SQL executed.', changes: result.changes, lastID: result.lastID });
      } else {
        // multiple statements
        await execAsync(sql);
        res.json({ ok: true, type: 'exec', message: 'Multiple statements executed. Use SELECT to retrieve rows.' });
      }
    }
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  } finally {
    // close DB and cleanup temp file if created
    if (db) {
      try {
        db.close(() => {});
      } catch (e) {}
    }
    if (cleanup) {
      try { cleanup(); } catch (e) {}
    }
  }
});

// Simple health check
app.get('/api/health', (req, res) => {
  res.json({ ok: true, now: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`SQL Tool server listening on http://localhost:${PORT}`);
  console.log(`Open http://localhost:${PORT}/ in your browser to use the UI (served from ./public)`);
});
