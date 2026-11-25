const path = require('path');
const { Parser, Language } = require('@willbooster/web-tree-sitter');

(async () => {
  await Parser.init({ locateFile: (file) => path.join(__dirname, '..', 'node_modules', '@willbooster', 'web-tree-sitter', file) });
  const language = await Language.load(path.join(__dirname, '..', 'node_modules', '@willbooster', 'tree-sitter-cpp', 'tree-sitter-cpp.wasm'));
  const parser = new Parser();
  parser.setLanguage(language);
  const source = `
int a, b = 2;
extern int ext;
int decl(int);
int (*fp)(int);
static const char *name = "x";
struct S { int x, y; void m(); };
class F { F(); ~F(); int operator+(int); };
enum class E : int { A, B = 2 };
typedef int MyInt;
using Alias = S;
`;
  const tree = parser.parse(source);
  const walk = (node, depth = 0) => {
    const fields = [];
    for (let i = 0; i < node.childCount; i++) {
      const f = node.fieldNameForChild(i);
      if (f) fields.push(`${f}:${node.child(i).type}`);
    }
    if (['declaration', 'field_declaration', 'function_definition', 'enum_specifier', 'class_specifier'].includes(node.type)) {
      console.log(' '.repeat(depth) + node.type, fields.join(', '), '|', node.text.replace(/\s+/g, ' ').slice(0, 70));
    }
    for (const child of node.namedChildren) walk(child, depth + 1);
  };
  walk(tree.rootNode);
  tree.delete();
  parser.delete();
})().catch((err) => { console.error(err); process.exit(1); });
