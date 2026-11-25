/**
 * @file 注释规范检查：确保每个源文件有 @file 头注释、导出符号有 JSDoc。
 * Comment-standard check for file headers and exported-symbol JSDoc.
 *
 * 职责 / Responsibilities:
 * - 扫描 src/ 与 test/ 下的 TypeScript 文件。
 * - 校验文件头包含 `@file`。
 * - 校验导出声明（含导出类的公开成员）有 JSDoc。
 * - 校验有参数的函数记录 `@param`，非 void 返回值记录 `@returns`。
 *
 * 边界 / Boundaries:
 * - 只做静态语法检查，不判断注释内容是否准确。
 * - 不检查 ESBuild/Vitest 配置文件与 scripts/ 下的临时 spike。
 * - 不是 ESLint 替代品，不检查格式或类型。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const sourceRoots = [path.join(root, 'src'), path.join(root, 'test')];
const failures = [];

/** 递归列出 TypeScript 文件 / Recursively list TypeScript files. */
async function listTypeScriptFiles(directory) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTypeScriptFiles(absolute)));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      files.push(absolute);
    }
  }
  return files;
}

/** 记录一条失败 / Record one failure. */
function fail(file, node, message) {
  let line = 1;
  if (node) {
    const sourceFile = node.getSourceFile();
    line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  }
  failures.push(`${path.relative(root, file)}:${line} ${message}`);
}

/** 节点是否带 export 修饰符 / Whether a node has the export modifier. */
function isExported(node) {
  return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

/** 节点是否是非公开成员 / Whether a class member is private or protected. */
function isNonPublic(node) {
  return (
    node.modifiers?.some(
      (modifier) =>
        modifier.kind === ts.SyntaxKind.PrivateKeyword ||
        modifier.kind === ts.SyntaxKind.ProtectedKeyword,
    ) ?? false
  );
}

/** 节点是否带 JSDoc / Whether a node has a JSDoc block. */
function hasJsDoc(node) {
  return ts.getJSDocCommentsAndTags(node).some((doc) => ts.isJSDoc(doc));
}

/** 读取 JSDoc 标签名 / Collect lower-case JSDoc tag names. */
function jsDocTags(node) {
  return ts.getJSDocTags(node).map((tag) => tag.tagName.text.toLowerCase());
}

/** 返回值是否相当于 void / Whether the return type is effectively void. */
function isVoidLike(returnType) {
  const normalized = returnType.replace(/\s+/g, '');
  return (
    normalized === 'void' ||
    normalized === 'undefined' ||
    normalized === 'never' ||
    normalized === 'Promise<void>' ||
    normalized === 'Promise<undefined>' ||
    normalized === 'Promise<never>'
  );
}

/**
 * 校验可调用声明（函数/方法）的 JSDoc 标签。
 * Verify @param and @returns tags on a callable declaration.
 */
function checkCallable(file, node, sourceFile, label) {
  const tags = jsDocTags(node);
  const parameters = node.parameters ?? [];
  const parameterNames = parameters
    .map((parameter) => parameter.name.getText(sourceFile))
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));

  if (parameterNames.length > 0) {
    const paramTags = tags.filter((tag) => tag === 'param').length;
    if (paramTags < parameterNames.length) {
      fail(
        file,
        node,
        `${label} 有 ${parameterNames.length} 个参数，但只有 ${paramTags} 个 @param / missing @param`,
      );
    }
  }

  const returnType = node.type?.getText(sourceFile);
  if (returnType && !isVoidLike(returnType) && !tags.includes('returns')) {
    fail(file, node, `${label} 返回 ${returnType}，缺少 @returns / missing @returns`);
  }
}

/**
 * 校验一个导出声明及其公开成员。
 * Check one exported declaration and its public members.
 */
function checkDeclaration(file, node, sourceFile) {
  const isFunction = ts.isFunctionDeclaration(node);
  const isClass = ts.isClassDeclaration(node);
  const isVariable = ts.isVariableStatement(node);

  if (!hasJsDoc(node)) {
    const name = node.name?.getText(sourceFile) ?? 'export';
    fail(file, node, `导出符号 ${name} 缺少 JSDoc / missing JSDoc`);
    return;
  }

  if (isFunction) {
    checkCallable(file, node, sourceFile, node.name?.getText(sourceFile) ?? 'function');
    return;
  }

  if (!isClass) {
    // 变量声明上的 JSDoc 属于整个 statement；其内部箭头函数不强制标签检查。
    void isVariable;
    return;
  }

  for (const member of node.members) {
    if (isNonPublic(member)) {
      continue;
    }
    if (
      !ts.isMethodDeclaration(member) &&
      !ts.isGetAccessorDeclaration(member) &&
      !ts.isSetAccessorDeclaration(member) &&
      !ts.isConstructorDeclaration(member) &&
      !ts.isPropertyDeclaration(member)
    ) {
      continue;
    }

    const label = ts.isConstructorDeclaration(member)
      ? `${node.name?.getText(sourceFile) ?? 'class'}.constructor`
      : member.name?.getText(sourceFile) ?? 'member';

    if (!hasJsDoc(member)) {
      fail(file, member, `公开成员 ${label} 缺少 JSDoc / missing JSDoc`);
      continue;
    }

    if (!ts.isPropertyDeclaration(member)) {
      checkCallable(file, member, sourceFile, label);
    }
  }
}

/**
 * 校验单个文件。
 * Check one file.
 */
async function checkFile(file) {
  const text = await fs.readFile(file, 'utf8');
  const header = text.match(/^\s*\/\*\*([\s\S]*?)\*\//);
  if (!header || !header[1].includes('@file')) {
    failures.push(`${path.relative(root, file)}:1 缺少包含 @file 的文件头注释 / missing @file header`);
  }

  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const statement of sourceFile.statements) {
    if (isExported(statement)) {
      checkDeclaration(file, statement, sourceFile);
    }
  }
}

const files = (await Promise.all(sourceRoots.map((directory) => listTypeScriptFiles(directory)))).flat();
await Promise.all(files.map((file) => checkFile(file)));

if (failures.length > 0) {
  console.error(`注释规范检查失败 / Comment check failed (${failures.length}):`);
  for (const failure of failures) {
    console.error(`  ${failure}`);
  }
  process.exit(1);
}

console.log(`注释规范检查通过 / Comment check passed (${files.length} files).`);
