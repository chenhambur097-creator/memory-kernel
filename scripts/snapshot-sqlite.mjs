#!/usr/bin/env node
// Consistent local snapshot of the kernel SQLite database:
//   read-only connection -> VACUUM INTO temp db -> PRAGMA integrity_check
//   -> gzip -> keep the newest N dated snapshots (default 3).
//
// Usage:
//   node scripts/snapshot-sqlite.mjs [--db=data/kernel.sqlite] [--out=backups/kernel-snapshots] [--keep=3]
// Env: MEM_DB_PATH, MEM_SNAPSHOT_DIR
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? 'true'];
}));
const DB_PATH = path.resolve(args.db || process.env.MEM_DB_PATH || 'data/kernel.sqlite');
const OUT_DIR = path.resolve(args.out || process.env.MEM_SNAPSHOT_DIR || 'backups/kernel-snapshots');
const KEEP = Math.max(1, Number(args.keep || 3));
if (!fs.existsSync(DB_PATH)) {
  console.error(`[snapshot] database not found: ${DB_PATH}`);
  process.exit(1);
}
fs.mkdirSync(OUT_DIR, { recursive: true });

const stamp = new Date().toISOString().slice(0, 10);
const tmpSql = path.join(OUT_DIR, `.kernel-${stamp}.sqlite.tmp`);
const tmpGz = `${tmpSql}.gz`;
const outGz = path.join(OUT_DIR, `kernel-${stamp}.sqlite.gz`);
for (const p of [tmpSql, `${tmpSql}-journal`, `${tmpSql}-wal`, `${tmpSql}-shm`, tmpGz]) {
  if (fs.existsSync(p)) fs.rmSync(p, { force: true });
}

let integrity = '';
try {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    db.prepare('VACUUM INTO ?').run(tmpSql);
  } finally {
    db.close();
  }
  const check = new DatabaseSync(tmpSql, { readOnly: true });
  try {
    const row = check.prepare('PRAGMA integrity_check').get();
    integrity = row?.integrity_check || JSON.stringify(row);
  } finally {
    check.close();
  }
  if (integrity !== 'ok') throw new Error(`integrity_check failed: ${integrity}`);
  await pipeline(fs.createReadStream(tmpSql), zlib.createGzip({ level: 9 }), fs.createWriteStream(tmpGz));
  fs.renameSync(tmpGz, outGz);
} finally {
  for (const p of [tmpSql, `${tmpSql}-journal`, `${tmpSql}-wal`, `${tmpSql}-shm`, tmpGz]) {
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  }
}

const snapshots = fs.readdirSync(OUT_DIR)
  .filter((f) => /^kernel-\d{4}-\d{2}-\d{2}\.sqlite\.gz$/.test(f))
  .sort()
  .reverse();
for (const old of snapshots.slice(KEEP)) fs.rmSync(path.join(OUT_DIR, old), { force: true });
const kept = snapshots.slice(0, KEEP);

console.log(`[snapshot] ${outGz} (${(fs.statSync(outGz).size / (1024 * 1024)).toFixed(1)} MB)`);
console.log(`[snapshot] integrity_check=${integrity}; keep=${KEEP}: ${kept.join(', ')}`);
