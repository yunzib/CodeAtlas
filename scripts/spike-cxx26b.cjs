const path = require('path');
const { Parser, Language } = require('@willbooster/web-tree-sitter');

(async () => {
  await Parser.init({ locateFile: (file) => path.join(__dirname, '..', 'node_modules', '@willbooster', 'web-tree-sitter', file) });
  const language = await Language.load(path.join(__dirname, '..', 'node_modules', '@willbooster', 'tree-sitter-cpp', 'tree-sitter-cpp.wasm'));
  const parser = new Parser();
  parser.setLanguage(language);
  for (const source of [
    `constexpr auto r = ^^T;`,
    `constexpr auto r = ^^int; constexpr auto m = [:r:];`,
    `template <typename T> constexpr auto name() { return ^^T; }`,
  ]) {
    const tree = parser.parse(source);
    console.log(JSON.stringify(source), 'hasError:', tree.rootNode.hasError, tree.rootNode.toString().slice(0, 300));
    tree.delete();
  }
  parser.delete();
})().catch((err) => { console.error(err); process.exit(1); });
