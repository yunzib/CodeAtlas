const path = require('path');
const { Parser, Language } = require('@willbooster/web-tree-sitter');

(async () => {
  await Parser.init({
    locateFile: () =>
      path.join(__dirname, '..', 'node_modules', '@willbooster', 'web-tree-sitter', 'web-tree-sitter.wasm'),
  });
  const lang = await Language.load(
    path.join(__dirname, '..', 'node_modules', '@willbooster', 'tree-sitter-cpp', 'tree-sitter-cpp.wasm'),
  );
  const parser = new Parser();
  parser.setLanguage(lang);
  const tree = parser.parse('void outer::Widget::draw() {}');
  console.log(tree.rootNode.toString());
  const fn = tree.rootNode.namedChildren[0];
  const decl = fn.childForFieldName('declarator');
  console.log('declarator', decl.type, decl.text);
  const qi = decl.childForFieldName('declarator');
  console.log('inner', qi?.type, qi?.text);
  if (qi) {
    console.log('scope field:', qi.childForFieldName('scope')?.type, qi.childForFieldName('scope')?.text);
    console.log('name field:', qi.childForFieldName('name')?.type, qi.childForFieldName('name')?.text);
    for (const child of qi.namedChildren) {
      console.log('child', child.type, child.text, 'fields', Object.entries(child.fieldName ? { [child.fieldName]: true } : {}));
    }
  }
})();
