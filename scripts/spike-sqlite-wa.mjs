import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import SQLiteESMFactory from 'wa-sqlite/dist/wa-sqlite.mjs';
import * as SQLite from 'wa-sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmBinary = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'wa-sqlite', 'dist', 'wa-sqlite.wasm'));
const module = await SQLiteESMFactory({ wasmBinary });
const sqlite3 = SQLite.Factory(module);
const db = await sqlite3.open_v2(':memory:');
let fts5 = 'missing';
try {
  await sqlite3.exec(db, "create virtual table t using fts5(name, tokenize='unicode61');");
  await sqlite3.exec(db, "insert into t(name) values ('task_struct'), ('foo::bar'), ('container_of');");
  const rows = [];
  await sqlite3.exec(db, "select name from t where t match 'task*'", (row) => rows.push(row));
  fts5 = JSON.stringify(rows);
} catch (err) {
  fts5 = 'error: ' + err.message;
}
console.log(JSON.stringify({ fts5 }, null, 2));
await sqlite3.close(db);
