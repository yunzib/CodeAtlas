const path = require('path');
const initSqlJs = require('fts5-sql-bundle').default;

(async () => {
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(__dirname, '..', 'node_modules', 'fts5-sql-bundle', 'dist', file),
  });
  const db = new SQL.Database();
  db.run("CREATE VIRTUAL TABLE t USING fts5(name, qualified_name, search_text, tokenize='unicode61 remove_diacritics 2')");
  db.run("INSERT INTO t(rowid, name, qualified_name, search_text) VALUES (1, 'task_struct', 'task_struct', 'task_struct task struct'), (2, 'task_state', 'sched::task_state', 'task_state task state sched')");
  for (const q of ['task*', 'task* AND struct*', '"task"*', 'task* AND state*', 'sched*']) {
    try {
      const res = db.exec(`SELECT rowid, name, bm25(t, 10.0, 4.0, 1.0) AS score FROM t WHERE t MATCH '${q}' ORDER BY score`);
      console.log(q, '=>', JSON.stringify(res[0]?.values ?? []));
    } catch (err) {
      console.log(q, '=> ERROR', err.message);
    }
  }
})();
