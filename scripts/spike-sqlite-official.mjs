import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

const sqlite3 = await sqlite3InitModule();
const db = new sqlite3.oo1.DB(':memory:', 'ct');
let fts5 = 'missing';
try {
  db.exec("create virtual table t using fts5(name, tokenize='unicode61');");
  db.exec("insert into t(name) values ('task_struct'), ('foo::bar'), ('container_of');");
  const rows = [];
  db.exec({
    sql: "select name from t where t match 'task*'",
    rowMode: 'array',
    callback: (row) => rows.push(row),
  });
  fts5 = JSON.stringify(rows);
} catch (err) {
  fts5 = 'error: ' + err.message;
}
console.log(JSON.stringify({ sqlite: sqlite3.version.libVersion, fts5 }, null, 2));
