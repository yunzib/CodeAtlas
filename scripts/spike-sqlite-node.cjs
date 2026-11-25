const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
let fts5 = 'missing';
try {
  db.exec("create virtual table t using fts5(name, tokenize='unicode61');");
  db.exec("insert into t(name) values ('task_struct'), ('foo::bar'), ('container_of');");
  fts5 = JSON.stringify(db.prepare("select name from t where t match 'task*'").all());
} catch (err) {
  fts5 = 'error: ' + err.message;
}
const version = db.prepare('select sqlite_version() as v').get().v;
console.log(JSON.stringify({ sqlite: version, fts5 }, null, 2));
db.close();
