/**
 * @file 符号提取器：把 Tree-sitter 语法树转换为索引符号。
 * Symbol extractor that converts Tree-sitter syntax trees into index symbols.
 *
 * 职责 / Responsibilities:
 * - 遍历声明、定义、宏、命名空间、类、枚举与 Modules 节点。
 * - 记录名字、种类、角色、范围、作用域、模块名与条件分支标记。
 * 边界 / Boundaries:
 * - 不访问数据库，不依赖 vscode，不执行宏展开或类型推导。
 * - 跳过函数体内部的局部变量，避免索引噪声。
 */

import type { Node, Tree } from '@willbooster/web-tree-sitter';
import type {
  DocumentDirectives,
  ExtractedInclude,
  ExtractedSymbol,
  ImportDirective,
  SymbolKind,
  SymbolRole,
} from './types';

/**
 * 一次文件提取的结果。
 * Result of extracting one file.
 *
 * `parseErrors` 目前是 0/1 标记而非精确错误数：Tree-sitter 的 `hasError`
 * 只能说明树中存在错误，逐节点统计既慢又对用户没有额外价值。
 * `parseErrors` is a 0/1 flag because `hasError` is a boolean, not an error count.
 */
export interface ExtractionResult {
  /** 提取到的全部符号 / All extracted symbols. */
  symbols: ExtractedSymbol[];
  /** 文件声明的模块名；非模块文件为空串 / Declared module name, empty if none. */
  moduleName: string;
  /** import 的模块名，阶段一只记录不解析 / Imported module names, recorded only. */
  imports: string[];
  /** `#include` 指令，仅用于定义排序 / Include directives, used for ranking only. */
  includes: ExtractedInclude[];
  /** 解析错误标记（0/1）/ Parse-error flag (0/1). */
  parseErrors: number;
}

/**
 * 签名最大长度。
 * Maximum stored signature length.
 *
 * SQLite 是内存库，签名按符号数线性占用内存；160 字符足够展示声明，
 * 又能显著压低模板密集工程的数据库体积。
 * Signatures are display-only; the cap keeps the in-memory database compact.
 */
const SIGNATURE_MAX_LENGTH = 160;

/** 作用域帧 / A scope frame used while walking the tree. */
interface ScopeFrame {
  name: string;
  kind: 'namespace' | 'class' | 'struct' | 'union' | 'enum';
}

/**
 * 遍历上下文。
 * Walk context inherited by child nodes.
 *
 * 作用域与条件分支都随递归向下传递，而不是回溯时重新计算，
 * 这样每个节点只需 O(1) 组合，避免在深层模板代码中反复拼接字符串。
 * Scope and condition are threaded downward so each node pays O(1) to combine.
 */
interface WalkContext {
  scopes: ScopeFrame[];
  conditionalExpr: string;
  conditionScore: number;
  isExport: boolean;
  /** 当前是否位于文件内部链接作用域（static/匿名 namespace）/ Internal-linkage context. */
  fileLocal: boolean;
}

/**
 * 提取一个文件的全部符号。
 * Extract all symbols from one syntax tree.
 *
 * 这是纯语法级提取：不展开宏、不做重载解析、不判断声明是否可达。
 * 条件编译的每个分支都会被索引，只通过 `conditional` 标记降权，
 * 因为阶段一无法可靠得知用户的编译宏集合。
 * This is syntax-only extraction. Every conditional branch is indexed and only
 * down-ranked, since stage one has no reliable macro configuration.
 *
 * @param tree 已解析的语法树，函数只读不改 / Parsed tree; read-only.
 * @param uri 文件 URI，写入每个符号 / File URI copied into each symbol.
 * @param defines L1 用户宏，仅用于条件分支排序 / L1 macros used only for ranking.
 * @returns 符号、模块名、import 列表与错误标记 / Symbols, module name, imports, error flag.
 */
export function extractSymbols(tree: Tree, uri: string, defines: string[] = []): ExtractionResult {
  const symbols: ExtractedSymbol[] = [];
  const imports: string[] = [];
  const includes: ExtractedInclude[] = [];
  let moduleName = '';

  const visit = (node: Node, context: WalkContext): void => {
    switch (node.type) {
      case 'module_declaration': {
        const name = node.childForFieldName('name')?.text.trim() ?? moduleNameFromText(node.text);
        if (name) {
          moduleName = name;
        }
        return;
      }
      case 'import_declaration': {
        const name = node.childForFieldName('name')?.text.trim() ?? importNameFromText(node.text);
        if (name) {
          imports.push(name);
        }
        return;
      }
      case 'export_declaration': {
        for (const child of node.namedChildren) {
          visit(child, { ...context, isExport: true });
        }
        return;
      }
      case 'template_declaration':
      case 'linkage_specification': {
        for (const child of node.namedChildren) {
          if (child.type !== 'template_parameter_list') {
            visit(child, context);
          }
        }
        return;
      }
      case 'namespace_definition': {
        const nameNode = node.childForFieldName('name');
        const name = nameNode?.text.trim() ?? '';
        if (nameNode && name) {
          // `namespace kwik::view` 的 name 是 nested_namespace_specifier。只把整串
          // 当成名字会让 `view` 这个名字查不到，进而触发前缀搜索乱跳；这里按
          // `::` 拆成逐级 namespace 符号，并保留每一级的位置与 scope。
          emitNamespaceSegments(nameNode, context, node);
        }
        const body = node.childForFieldName('body');
        if (body) {
          // 源码文件里的匿名 namespace 是内部链接；头文件里的匿名 namespace
          // 会被每个包含者各自实例化，不能阻止从包含者跳到头文件。
          const bodyContext =
            !name && !isHeaderFile(uri)
              ? { ...context, fileLocal: true }
              : withScope(context, name, 'namespace');
          visit(body, bodyContext);
        }
        return;
      }
      case 'namespace_alias_definition': {
        // `namespace view = kwik::view;` 是源码中真实存在的 `view` 定义位置。
        // 索引它可以让点击 `view` 得到确定的别名位置，而不是退化成前缀命中。
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          emit(nameNode, 'namespace', 'definition', context, node);
        }
        return;
      }
      case 'class_specifier':
      case 'struct_specifier':
      case 'union_specifier': {
        const kind = node.type === 'class_specifier' ? 'class' : node.type === 'struct_specifier' ? 'struct' : 'union';
        const nameNode = node.childForFieldName('name');
        const body = node.childForFieldName('body');
        if (nameNode) {
          // `class Base;` 是前向声明，不是定义；否则 Ctrl+Click 会把它和真正定义一起返回。
          emit(nameNode, kind, body ? 'definition' : 'declaration', context, node);
        }
        if (body) {
          visit(body, withScope(context, nameNode?.text.trim() ?? '', kind));
        }
        return;
      }
      case 'enum_specifier': {
        const nameNode = node.childForFieldName('name');
        const body = node.childForFieldName('body');
        if (nameNode) {
          emit(nameNode, 'enum', body ? 'definition' : 'declaration', context, node);
        }
        if (body) {
          visit(body, withScope(context, nameNode?.text.trim() ?? '', 'enum'));
        }
        return;
      }
      case 'function_definition': {
        const declarator = node.childForFieldName('declarator');
        // `SYSCALL_DEFINE2(name, unsigned int, fd) { … }` 没有返回类型，是宏生成的函数定义，
        // 源码里并不存在名为 SYSCALL_DEFINE2 的函数。
        if (declarator && !isTypelessMacroDefinition(node, declarator)) {
          // `Size LazyListRow::onMeasure()` 是类外定义，语法树里没有 class 祖先；
          // 只能靠限定名判断它是方法。否则会索引成自由函数，种类偏好完全错位。
          const kind: SymbolKind =
            isMethodContext(context) || qualifiedScopeOf(declarator) ? 'method' : 'function';
          const fileLocal = context.fileLocal || (!isHeaderFile(uri) && hasStaticStorage(node));
          emitDeclarator(declarator, kind, 'definition', context, node, fileLocal);
        }
        // 函数体内部的局部变量不进入全局索引：它们是实现细节，
        // 全局搜索应优先返回可复用的声明，而不是每个函数里的临时变量。
        return;
      }
      case 'declaration': {
        // `static DEVICE_ATTR_RW(attr);` 会被解析成“类型 DEVICE_ATTR_RW + 括号声明符 (attr)”，
        // 这里只有宏调用，没有被声明的符号。
        if (isMacroInvocationDeclaration(node)) {
          return;
        }
        // 一条声明可能包含多个 declarator（int a, b = 2;），必须逐个提取，
        // 否则会漏掉除第一个以外的变量。
        const declarators = node.childrenForFieldName('declarator');
        const fileLocal = context.fileLocal || (!isHeaderFile(uri) && hasStaticStorage(node));
        for (const declarator of declarators) {
          const functionDeclarator = isFunctionDeclarator(declarator);
          const isMethod = isMethodContext(context) || qualifiedScopeOf(declarator) !== null;
          const kind: SymbolKind = functionDeclarator ? (isMethod ? 'method' : 'function') : 'variable';
          const role: SymbolRole = functionDeclarator ? 'declaration' : variableRole(node, declarator);
          emitDeclarator(declarator, kind, role, context, node, fileLocal);
        }
        // `static struct foo { … } foo;` 的结构体定义位于声明的类型位置；
        // 本分支提前 return，必须显式下钻，否则结构体与字段整体丢失。
        for (const child of node.namedChildren) {
          if (isNamedTypeSpecifier(child.type) && child.childForFieldName('body')) {
            visit(child, context);
          }
        }
        return;
      }
      case 'field_declaration': {
        const declarators = node.childrenForFieldName('declarator');
        for (const declarator of declarators) {
          const isMethod = isFunctionDeclarator(declarator);
          const kind: SymbolKind = isMethod ? 'method' : 'field';
          // 类内只有声明、没有函数体；内联定义会被 grammar 解析为 function_definition。
          // In-class members are declarations; inline bodies become function_definition nodes.
          emitDeclarator(declarator, kind, isMethod ? 'declaration' : 'definition', context, node);
        }
        return;
      }
      case 'preproc_def':
      case 'preproc_function_def': {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          // 宏是预处理器的全局文本替换，不受 namespace/class 作用域限制；
          // 套用当前 scope 会生成 `kernel::container_of` 这类不存在于源码的限定名。
          emit(nameNode, 'macro', 'definition', { ...context, scopes: [], fileLocal: false }, node);
        }
        return;
      }
      case 'type_definition': {
        const declarator = node.childForFieldName('declarator');
        if (declarator) {
          emitDeclarator(declarator, 'type_alias', 'definition', context, node);
        }
        // `typedef struct { ... } Foo;` 的成员只存在于 body 内；
        // 该分支提前 return，必须显式下钻，否则成员会整体丢失。
        for (const child of node.namedChildren) {
          if (child !== declarator && isNamedTypeSpecifier(child.type)) {
            visit(child, context);
          }
        }
        return;
      }
      case 'alias_declaration': {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          emit(nameNode, 'type_alias', 'definition', context, node);
        }
        return;
      }
      case 'concept_definition': {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          emit(nameNode, 'concept', 'definition', context, node);
        }
        return;
      }
      case 'enumerator': {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          emit(nameNode, 'enumerator', 'definition', context, node);
        }
        return;
      }
      case 'preproc_ifdef':
      case 'preproc_if':
      case 'preproc_elif':
      case 'preproc_else': {
        // 头文件保护（#ifndef X / #define X）不是真正的条件分支：
        // 若按条件处理，所有头文件符号都会被统一降权，排序会系统性偏向 .c 文件。
        const guard = includeGuardName(node);
        if (guard) {
          for (const child of node.namedChildren) {
            // guard 宏本身是内部实现，索引它只会制造噪声。
            if (child.type === 'preproc_def' && child.childForFieldName('name')?.text.trim() === guard) {
              continue;
            }
            visit(child, context);
          }
          return;
        }

        // 条件编译的所有分支都索引（架构红线），只用条件表达式标记降权。
        // 不判断“活跃分支”，因为那需要完整宏配置，且会随用户配置变化而失效。
        const condition = conditionalOf(node);
        const conditionalExpr = combineConditions(context.conditionalExpr, condition);
        const conditionScore = context.conditionScore + branchConditionScore(node, defines);
        for (const child of node.namedChildren) {
          visit(child, { ...context, conditionalExpr, conditionScore });
        }
        return;
      }
      case 'preproc_include': {
        const pathNode = node.childForFieldName('path');
        if (pathNode) {
          const raw = pathNode.text.trim();
          const quoted = raw.startsWith('"');
          const name = raw.replace(/^["<]/, '').replace(/[">]$/, '').trim();
          if (name) {
            includes.push({
              name,
              quoted,
              line: pathNode.startPosition.row,
              character: pathNode.startPosition.column,
              endLine: pathNode.endPosition.row,
              endCharacter: pathNode.endPosition.column,
            });
          }
        }
        return;
      }
      case 'compound_literal_expression':
        // `(struct clk_init_data){ … }` 里的类型名只是引用，不是结构体定义；
        // 记成 definition 会让同文件的 F12 抢在头文件里的真定义前面。
        return;
      case 'friend_declaration':
      case 'using_declaration':
      case 'static_assert_declaration':
      case 'preproc_call':
        return;
      default: {
        for (const child of node.namedChildren) {
          visit(child, context);
        }
      }
    }
  };

  /**
   * 写入一个符号。
   * Push one symbol.
   *
   * `scopeOverride` 用于限定名（`Kernel::run`）和嵌套 namespace 分段；
   * `rangeEnd` 取整个声明/定义的结束位置，供光标所在容器的精确判断使用。
   * The range end covers the whole declaration so enclosing scopes can be resolved exactly.
   */
  const pushSymbol = (
    name: string,
    kind: SymbolKind,
    role: SymbolRole,
    context: WalkContext,
    signatureNode: Node,
    fileLocal: boolean,
    scopeOverride: string,
    position: { line: number; character: number; endLine: number; endCharacter: number },
  ): void => {
    const trimmedName = name.trim();
    // 匿名类型没有稳定名字；裸 `operator` 通常意味着 grammar 未把运算符 token
    // 归入 operator_name，写入索引只会产生无法跳转的噪声。
    if (!trimmedName || trimmedName === 'operator' || trimmedName.startsWith('<anonymous')) {
      return;
    }
    symbols.push({
      uri,
      name: trimmedName,
      qualifiedName: scopeOverride ? `${scopeOverride}::${trimmedName}` : trimmedName,
      kind,
      role,
      line: position.line,
      character: position.character,
      endLine: position.endLine,
      endCharacter: position.endCharacter,
      rangeEndLine: signatureNode.endPosition.row,
      rangeEndCharacter: signatureNode.endPosition.column,
      scope: scopeOverride,
      fileLocal,
      moduleName,
      conditional: context.conditionalExpr.length > 0,
      conditionalExpr: context.conditionalExpr,
      conditionScore: context.conditionScore,
      isExport: context.isExport,
      signature: firstLine(signatureNode.text).slice(0, SIGNATURE_MAX_LENGTH),
    });
  };

  const emit = (
    nameNode: Node,
    kind: SymbolKind,
    role: SymbolRole,
    context: WalkContext,
    signatureNode: Node,
  ): void => {
    const scope = context.scopes.map((frame) => frame.name).filter(Boolean).join('::');
    pushSymbol(nameNode.text, kind, role, context, signatureNode, context.fileLocal, scope, {
      line: nameNode.startPosition.row,
      character: nameNode.startPosition.column,
      endLine: nameNode.endPosition.row,
      endCharacter: nameNode.endPosition.column,
    });
  };

  /**
   * 把 `namespace a::b::c` 拆成逐级 namespace 符号。
   * Emit every component of a nested namespace definition.
   *
   * 只索引最后一级会让 `b` 无法按名字命中；只索引整串又会制造源码里不存在的
   * `a::b::c` 符号。逐级写入同时保留真实名字、scope 与列位置。
   */
  const emitNamespaceSegments = (nameNode: Node, context: WalkContext, signatureNode: Node): void => {
    const text = nameNode.text;
    let searchFrom = 0;
    let scope = '';
    for (const rawSegment of text.split('::')) {
      const segment = rawSegment.trim();
      if (!segment) {
        continue;
      }
      const offset = text.indexOf(segment, searchFrom);
      if (offset < 0) {
        continue;
      }
      const start = positionAtOffset(nameNode.startPosition, text, offset);
      const end = positionAtOffset(nameNode.startPosition, text, offset + segment.length);
      pushSymbol(segment, 'namespace', 'definition', context, signatureNode, context.fileLocal, scope, {
        line: start.row,
        character: start.column,
        endLine: end.row,
        endCharacter: end.column,
      });
      scope = scope ? `${scope}::${segment}` : segment;
      searchFrom = offset + segment.length;
    }
  };

  const emitDeclarator = (
    declarator: Node,
    kind: SymbolKind,
    role: SymbolRole,
    context: WalkContext,
    signatureNode: Node,
    fileLocal?: boolean,
  ): void => {
    const nameNode = findNameNode(declarator);
    if (!nameNode) {
      return;
    }
    const declaredScope = qualifiedScopeOf(declarator);
    const contextScope = context.scopes.map((frame) => frame.name).filter(Boolean).join('::');
    const scope = combineScopes(contextScope, declaredScope);
    pushSymbol(nameNode.text, kind, role, context, signatureNode, fileLocal ?? context.fileLocal, scope, {
      line: nameNode.startPosition.row,
      character: nameNode.startPosition.column,
      endLine: nameNode.endPosition.row,
      endCharacter: nameNode.endPosition.column,
    });
  };

  visit(tree.rootNode, {
    scopes: [],
    conditionalExpr: '',
    conditionScore: 0,
    isExport: false,
    fileLocal: false,
  });

  return {
    symbols,
    moduleName,
    imports,
    includes,
    parseErrors: tree.rootNode.hasError ? 1 : 0,
  };
}

/**
 * 只提取当前文档的模块与 include/import 指令。
 * Extract only module, include, and import directives from one document.
 *
 * 诊断只想检查指令，不构建完整符号表；这里复用同一棵树与名称解析，
 * 避免为一个文件生成数千个 ExtractedSymbol。
 * Diagnostics avoid building the full symbol list; this walk reuses the same tree.
 *
 * @param tree 已解析的语法树 / Parsed syntax tree.
 * @returns 模块名与指令位置 / Module name and directive ranges.
 */
export function extractDirectives(tree: Tree): DocumentDirectives {
  const includes: ExtractedInclude[] = [];
  const imports: ImportDirective[] = [];
  let moduleName = '';

  const visit = (node: Node): void => {
    switch (node.type) {
      case 'module_declaration': {
        const name = node.childForFieldName('name')?.text.trim() ?? moduleNameFromText(node.text);
        if (name) {
          moduleName = name;
        }
        return;
      }
      case 'import_declaration': {
        const nameNode = node.childForFieldName('name');
        const name = nameNode?.text.trim() ?? importNameFromText(node.text);
        if (name) {
          const range = nameNode ?? node;
          imports.push({
            name,
            line: range.startPosition.row,
            character: range.startPosition.column,
            endLine: range.endPosition.row,
            endCharacter: range.endPosition.column,
          });
        }
        return;
      }
      case 'preproc_include': {
        const pathNode = node.childForFieldName('path');
        if (pathNode) {
          const raw = pathNode.text.trim();
          const quoted = raw.startsWith('"');
          const name = raw.replace(/^["<]/, '').replace(/[">]$/, '').trim();
          if (name) {
            includes.push({
              name,
              quoted,
              line: pathNode.startPosition.row,
              character: pathNode.startPosition.column,
              endLine: pathNode.endPosition.row,
              endCharacter: pathNode.endPosition.column,
            });
          }
        }
        return;
      }
      default:
        for (const child of node.namedChildren) {
          visit(child);
        }
    }
  };

  visit(tree.rootNode);
  return { moduleName, imports, includes };
}

/** 进入一个命名作用域 / Enter a named scope. */
function withScope(context: WalkContext, name: string, kind: ScopeFrame['kind']): WalkContext {
  if (!name) {
    return context;
  }
  return { ...context, scopes: [...context.scopes, { name, kind }] };
}

/** 当前是否位于类/结构体/联合体内部 / Whether the current scope is a class-like body. */
function isMethodContext(context: WalkContext): boolean {
  return context.scopes.some((frame) => frame.kind === 'class' || frame.kind === 'struct' || frame.kind === 'union');
}

/** 判断声明是否是函数（而非函数指针变量）/ Whether a declarator declares a function. */
function isFunctionDeclarator(node: Node): boolean {
  switch (node.type) {
    case 'init_declarator':
    case 'attributed_declarator':
    case 'pointer_declarator':
    case 'reference_declarator': {
      // `View *findById(...)` 的声明符是 pointer_declarator 包着 function_declarator，
      // 必须继续下钻，否则会被误判成变量。
      const inner = node.childForFieldName('declarator') ?? lastNamedChild(node);
      return inner ? isFunctionDeclarator(inner) : false;
    }
    case 'function_declarator': {
      const inner = node.childForFieldName('declarator');
      // int (*fp)(int) 是函数指针变量：function_declarator 包着 parenthesized_declarator。
      return inner?.type !== 'parenthesized_declarator';
    }
    default:
      return false;
  }
}

/** 变量是声明还是定义 / Whether a variable declaration is a definition. */
function variableRole(declaration: Node, declarator: Node): SymbolRole {
  const isExtern =
    declaration.namedChildren.some(
      (child) => child.type === 'storage_class_specifier' && child.text.trim() === 'extern',
    ) ?? false;
  const hasInitializer = declarator.type === 'init_declarator';
  // `extern int x;` 只是声明；`extern int x = 1;` 带初始化，按 C++ 规则是定义。
  return isExtern && !hasInitializer ? 'declaration' : 'definition';
}

/**
 * 找到声明符中的名字节点。
 * Find the name node inside a declarator.
 *
 * declarator 可能层层包裹 init/function/pointer/array/parenthesized 节点，
 * 名字永远在最内层；按字段递归比按节点文本猜测更稳定。
 * The name is always innermost; following fields is stabler than parsing text.
 */
function findNameNode(node: Node | null): Node | null {
  if (!node) {
    return null;
  }
  switch (node.type) {
    case 'identifier':
    case 'field_identifier':
    case 'type_identifier':
    case 'namespace_identifier':
    case 'destructor_name':
    case 'operator_name':
    case 'statement_identifier':
      return node;
    case 'qualified_identifier':
      // 多级限定名是右结合嵌套，必须继续下钻到最内层 identifier，
      // 否则 `outer::Widget::draw` 会被当成名字 `Widget::draw`。
      return findNameNode(node.childForFieldName('name') ?? lastNamedChild(node));
    case 'template_function':
    case 'template_method':
    case 'template_type':
      return node.childForFieldName('name') ?? findNameNode(lastNamedChild(node));
    case 'function_declarator':
    case 'pointer_declarator':
    case 'reference_declarator':
    case 'array_declarator':
    case 'parenthesized_declarator':
    case 'init_declarator':
    case 'attributed_declarator': {
      const inner = node.childForFieldName('declarator') ?? lastNamedChild(node);
      return findNameNode(inner);
    }
    default: {
      for (const child of node.namedChildren) {
        const found = findNameNode(child);
        if (found) {
          return found;
        }
      }
      return null;
    }
  }
}

/**
 * 提取限定名中的作用域，例如 `void Kernel::run()` 中的 `Kernel`。
 * Extract the qualifier from a qualified declarator.
 *
 * 类外定义不在 class_specifier 作用域内遍历，只能靠限定名恢复作用域；
 * 去掉空白是为了让 `Kernel :: run` 与 `Kernel::run` 产生同一个 scope。
 * Out-of-class definitions need this to recover their class scope.
 */
function qualifiedScopeOf(node: Node | null): string | null {
  if (!node) {
    return null;
  }
  switch (node.type) {
    case 'qualified_identifier': {
      // `__init foo_init` 会被猜成 `__init :: foo_init`，其中的 `::` 是补出来的 MISSING 节点。
      // 这不是真实限定名：前面的标识符是宏标注，作用域必须丢弃，否则函数会记成
      // 挂在假作用域下的 method。
      if (node.children.some((child) => child.isMissing)) {
        return null;
      }
      const scope = node.childForFieldName('scope');
      const name = node.childForFieldName('name');
      const outer = scope ? scope.text.replace(/\s+/g, '') : '';
      // grammar 对 `a::b::c` 采用右结合嵌套：外层 scope 是 `a`，
      // name 仍是 qualified_identifier（`b::c`），必须递归拼接才是完整作用域。
      if (name?.type === 'qualified_identifier') {
        const inner = qualifiedScopeOf(name);
        return [outer, inner].filter(Boolean).join('::') || null;
      }
      return outer || null;
    }
    case 'function_declarator':
    case 'pointer_declarator':
    case 'reference_declarator':
    case 'array_declarator':
    case 'parenthesized_declarator':
    case 'init_declarator':
    case 'attributed_declarator':
      return qualifiedScopeOf(node.childForFieldName('declarator') ?? lastNamedChild(node));
    default:
      return null;
  }
}

/**
 * 判断函数定义是否由宏生成、没有返回类型。
 * Whether a function definition is macro-generated and has no return type.
 *
 * 合法的 C/C++ 函数定义都有返回类型，只有构造与析构函数例外；
 * 它们的名字是限定名或析构名，不会被这里排除。
 * Only constructors and destructors lack a return type; they are kept.
 *
 * @param node 函数定义节点 / Function definition node.
 * @param declarator 声明符节点 / Declarator node.
 * @returns 没有任何类型或存储类说明符、且名字是普通标识符时为 true / True when typeless with a plain name.
 */
function isTypelessMacroDefinition(node: Node, declarator: Node): boolean {
  // 子节点每次访问都是新的包装对象，不能用对象身份比较，只能比节点 id。
  // Child accessors return fresh wrappers, so nodes are compared by id.
  const body = node.childForFieldName('body');
  const hasSpecifier = node.namedChildren.some(
    (child) =>
      child.id !== declarator.id && child.id !== body?.id && child.type !== 'comment',
  );
  if (hasSpecifier) {
    return false;
  }
  return findNameNode(declarator)?.type === 'identifier';
}

/**
 * 判断声明节点是否其实是一条宏调用语句。
 * Whether a declaration node is really a macro invocation statement.
 *
 * `static DEVICE_ATTR_RW(attr);` 会被解析成“类型 DEVICE_ATTR_RW + 括号声明符 (attr)”。
 * 真实声明的类型与声明符之间总有空白或 `*`，而宏名后紧贴左括号。
 * A macro name is immediately followed by `(`; a real type never is.
 *
 * @param node 声明节点 / Declaration node.
 * @returns 类型标识符紧贴括号声明符时为 true / True when the type touches a parenthesized declarator.
 */
function isMacroInvocationDeclaration(node: Node): boolean {
  const declarator = node.childForFieldName('declarator');
  if (!declarator || declarator.type !== 'parenthesized_declarator') {
    return false;
  }
  const typeNode = node.childForFieldName('type');
  return typeNode?.type === 'type_identifier' && typeNode.endIndex === declarator.startIndex;
}

/**
 * 判断节点是否是文件级 include guard，并返回 guard 宏名。
 * Detect a file-level include guard and return its macro name.
 *
 * 只接受 translation_unit 直接子节点、`#ifndef X` 且同层第一个宏定义也是 X 的形式；
 * 嵌套条件或 `#ifdef` 不会被误判，避免把真正的条件分支当成 guard。
 * Only top-level `#ifndef X` immediately defining X qualifies.
 */
function includeGuardName(node: Node): string | null {
  if (node.type !== 'preproc_ifdef' || node.parent?.type !== 'translation_unit') {
    return null;
  }
  if (!node.text.trimStart().startsWith('#ifndef')) {
    return null;
  }
  const name = node.childForFieldName('name')?.text.trim();
  if (!name) {
    return null;
  }
  const firstDefine = node.namedChildren.find((child) => child.type === 'preproc_def');
  return firstDefine?.childForFieldName('name')?.text.trim() === name ? name : null;
}

/**
 * 合并外层命名空间与限定名中的作用域。
 * Combine the enclosing namespace with a qualified declarator scope.
 *
 * `namespace ui { void Button::f() {} }` 的完整作用域是 `ui::Button`，
 * 否则跨命名空间同名类会在查询时混淆。已包含外层/以 `::` 开头的限定名不重复拼接。
 * Nested definitions need the namespace prefix to disambiguate same-named classes.
 *
 * @param contextScope 外层作用域 / Enclosing scope.
 * @param declaredScope 限定名中的作用域 / Scope from the qualified declarator.
 * @returns 完整作用域 / Full scope.
 */
function combineScopes(contextScope: string, declaredScope: string | null): string {
  if (!declaredScope) {
    return contextScope;
  }
  const declared = declaredScope.replace(/^::/, '');
  if (!contextScope || declared === contextScope || declared.startsWith(`${contextScope}::`)) {
    return declared;
  }
  return `${contextScope}::${declared}`;
}

/**
 * 计算条件分支的排序分。
 * Compute the ranking delta for a conditional branch.
 *
 * 只识别 `#ifdef NAME`、`#if defined(NAME)` 与它们的否定形式；`#else`/`#elif`
 * 及复杂表达式返回 0。该分数不会改变 condition/conditional 标记，
 * 也不代表分支真的活跃，仅让 L1 用户宏影响候选顺序。
 * Recognizes simple positive/negative macro tests; never infers the active branch.
 *
 * @param node 预处理分支节点 / Preprocessor branch node.
 * @param defines L1 用户宏 / L1 user macros.
 * @returns 排序分，范围由宏数量决定 / Ranking delta.
 */
function branchConditionScore(node: Node, defines: string[]): number {
  if (defines.length === 0) {
    return 0;
  }
  const firstLine = (node.text.split('\n')[0] ?? '').toLowerCase();
  let score = 0;
  for (const raw of defines) {
    const name = raw.split('=')[0]?.trim().toLowerCase() ?? '';
    if (!name) {
      continue;
    }
    if (
      firstLine.startsWith('#ifndef') ||
      firstLine.includes(`!defined(${name})`) ||
      firstLine.includes(`!defined ${name}`)
    ) {
      score -= 1;
    } else if (
      firstLine.startsWith('#ifdef') ||
      firstLine.includes(`defined(${name})`) ||
      firstLine.includes(`defined ${name}`)
    ) {
      score += 1;
    }
  }
  return score;
}

/** 条件分支的原始条件文本 / Raw condition text of a conditional branch. */
function conditionalOf(node: Node): string {
  // grammar 对 #if/#ifdef 暴露 condition 或 name 字段；#else 两者都没有，
  // 只能从首行指令回退，保证每个分支都至少带一个可读标记。
  const explicit = node.childForFieldName('condition') ?? node.childForFieldName('name');
  if (explicit) {
    return explicit.text.replace(/\s+/g, ' ').trim();
  }
  const firstLine = node.text.split('\n')[0] ?? '';
  return firstLine.replace(/^#\s*(ifdef|ifndef|if|elif|else)\s*/, '').trim() || 'else';
}

/** 合并嵌套条件，限制长度避免数据库膨胀 / Combine nested conditions with a length cap. */
function combineConditions(parent: string, child: string): string {
  if (!parent) {
    return child;
  }
  if (!child) {
    return parent;
  }
  // 条件只用于展示和降权，240 字符足够区分常见分支；
  // 无限拼接会让宏密集的内核头文件产生大量重复长字符串。
  return `${parent} && ${child}`.slice(0, 240);
}

/** 直接从文本解析模块名 / Parse a module name from raw text. */
function moduleNameFromText(text: string): string {
  return text.replace(/^\s*(export\s+)?module\s+/, '').replace(/;.*$/s, '').trim();
}

/** 直接从文本解析 import 名 / Parse an import name from raw text. */
function importNameFromText(text: string): string {
  return text.replace(/^\s*(export\s+)?import\s+/, '').replace(/;.*$/s, '').trim();
}

/**
 * 头文件扩展名。
 * Header extensions.
 *
 * 头文件里的 `static`/匿名 namespace 会被每个包含者各自实例化，
 * 不能按“文件私有”处理；模块接口 `.cppm` 不是文本包含，按源文件处理。
 * Header statics are textually included; module interfaces are not.
 */
const HEADER_FILE_PATTERN = /\.(h|hh|hpp|hxx|h\+\+|ipp|inl|tcc|tpp)(?:[?#].*)?$/i;

/** 文件 URI 是否指向头文件 / Whether the URI points to a header. */
function isHeaderFile(uri: string): boolean {
  return HEADER_FILE_PATTERN.test(uri);
}

/** 声明/定义节点是否带 `static` 存储类 / Whether the node has a `static` storage class. */
function hasStaticStorage(node: Node): boolean {
  return node.namedChildren.some(
    (child) => child.type === 'storage_class_specifier' && child.text.trim() === 'static',
  );
}

/** 判断节点是否是可递归的命名类型节点 / Whether a child is a named type specifier worth visiting. */
function isNamedTypeSpecifier(type: string): boolean {
  return (
    type === 'class_specifier' ||
    type === 'struct_specifier' ||
    type === 'union_specifier' ||
    type === 'enum_specifier'
  );
}

/** 最后一个命名子节点 / Last named child. */
function lastNamedChild(node: Node): Node | null {
  const children = node.namedChildren;
  return children.length > 0 ? children[children.length - 1]! : null;
}

/**
 * 在节点文本中按字符偏移计算绝对位置。
 * Convert a character offset inside a node's text to an absolute position.
 *
 * 嵌套 namespace 的每个分段没有独立语法节点，只能从整段文本的位置推算。
 * 换行符重置列号；`\r` 按普通字符计列，与 Tree-sitter 的列语义一致。
 * Segment positions are derived from the parent text; `\r` counts as a column.
 *
 * @param start 节点起始位置 / Start position of the node.
 * @param text 节点完整文本 / Full node text.
 * @param offset 字符偏移 / Character offset.
 * @returns 绝对位置 / Absolute position.
 */
function positionAtOffset(
  start: { row: number; column: number },
  text: string,
  offset: number,
): { row: number; column: number } {
  let row = start.row;
  let column = start.column;
  for (let index = 0; index < offset && index < text.length; index++) {
    if (text.charCodeAt(index) === 10) {
      row++;
      column = 0;
    } else {
      column++;
    }
  }
  return { row, column };
}

/**
 * 单行签名：去掉换行后的首行，并压缩空白。
 * First line of a declaration, normalized.
 *
 * 签名只用于搜索结果展示；截断到 160 字符可避免模板声明撑爆数据库和 tooltip。
 * Signatures are display-only; the cap keeps template-heavy headers compact.
 */
function firstLine(text: string): string {
  const newline = text.indexOf('\n');
  return (newline >= 0 ? text.slice(0, newline) : text).replace(/\s+/g, ' ').trim();
}
