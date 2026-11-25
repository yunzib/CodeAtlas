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
  const source = `
export module demo;
import <string>;

struct task_struct {
  int pid;
  void run(int x) { return; }
};

#define container_of(ptr, type, member) ((type *)((char *)(ptr) - offsetof(type, member)))

template <typename T> T add(T a, T b) { return a + b; }

int main() {
#ifdef __GNUC__
  return add(1, 2);
#else
  return 0;
#endif
}
`;
  const tree = parser.parse(source);
  const root = tree.rootNode;
  console.log('root:', root.type, 'hasError:', root.hasError);
  const walk = (node, depth = 0) => {
    const interesting = [
      'function_definition',
      'struct_specifier',
      'class_specifier',
      'enum_specifier',
      'namespace_definition',
      'preproc_def',
      'preproc_function_def',
      'preproc_ifdef',
      'template_declaration',
      'declaration',
      'field_declaration',
      'module_declaration',
      'import_declaration',
      'export_declaration',
    ];
    if (interesting.includes(node.type)) {
      console.log(' '.repeat(depth) + node.type, JSON.stringify(node.text.slice(0, 60)));
    }
    for (const child of node.namedChildren) walk(child, depth + 1);
  };
  walk(root);
  tree.delete();
  parser.delete();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
