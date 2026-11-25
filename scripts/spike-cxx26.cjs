const path = require('path');
const { Parser, Language } = require('@willbooster/web-tree-sitter');

(async () => {
  await Parser.init({
    locateFile: (file) => path.join(__dirname, '..', 'node_modules', '@willbooster', 'web-tree-sitter', file),
  });
  const language = await Language.load(
    path.join(__dirname, '..', 'node_modules', '@willbooster', 'tree-sitter-cpp', 'tree-sitter-cpp.wasm'),
  );
  const parser = new Parser();
  parser.setLanguage(language);
  const samples = {
    contracts: `int f(int x) pre(x > 0) post(r: r > 0) { return x + 1; }`,
    reflection: `constexpr auto r = ^T; constexpr auto m = [:r:];`,
    module: `export module foo; export namespace n { int x; } import bar;`,
  };
  for (const [name, source] of Object.entries(samples)) {
    const tree = parser.parse(source);
    const root = tree.rootNode;
    console.log('---', name, 'hasError:', root.hasError, 'sexp:', root.toString().slice(0, 400));
    tree.delete();
  }
  parser.delete();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
