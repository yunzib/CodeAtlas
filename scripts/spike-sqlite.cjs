const initSqlJs = require('sql.js');
const path = require('path');

async function main() {
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', file),
  });
  const db = new SQL.Database();
  const version = db.exec('select sqlite_version()')[0].values[0][0];
  let fts5 = 'missing';
  try {
    db.run("create virtual table t using fts5(name, tokenize='unicode61');");
    db.run("insert into t(name) values ('task_struct'), ('foo::bar'), ('container_of');");
    const res = db.exec("select name from t where t match 'task*'");
    fts5 = JSON.stringify(res[0]?.values ?? []);
  } catch (err) {
    fts5 = 'error: ' + err.message;
  }
  console.log(JSON.stringify({ sqlite: version, fts5 }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
