/**
 * @file 定义候选筛选：处理自身命中、作用域收敛与模块接口优先。
 * Definition candidate selection for self hits, scope narrowing, and module-interface preference.
 *
 * 职责 / Responsibilities:
 * - 跳过光标所在的同一符号，避免原地跳转。
 * - 用自身完整 scope 排除其他 namespace/类的同名符号。
 * - 光标在函数实现上时，优先其他文件的声明，并优先 `.cppm/.ixx/.mpp`。
 *
 * 边界 / Boundaries:
 * - 不访问数据库，不依赖 vscode；输入已是 Store 排序后的候选。
 * - 不做类型推导或重载解析。
 */

import type { SymbolRecord, SymbolRole } from './types';

/** 模块接口文件扩展名 / Module interface extensions. */
const MODULE_INTERFACE_PATTERN = /\.(cppm|ixx|mpp|ccm|cxxm)$/i;

/** 类型类符号；点击其定义时不应跳到前向声明 / Type-like kinds. */
const TYPE_KINDS = new Set<SymbolRecord['kind']>([
  'class',
  'struct',
  'union',
  'enum',
  'type_alias',
  'concept',
]);

/**
 * 判断记录是否从指定位置开始。
 * Whether a record starts at the given location.
 *
 * @param record 符号记录 / Symbol record.
 * @param uri 规范文件 URI / Canonical file URI.
 * @param line 行（0-based）/ 0-based line.
 * @param character 列（0-based）/ 0-based character.
 * @returns 同位置时为 true / True when the start position matches.
 */
export function isSameLocation(
  record: SymbolRecord,
  uri: string,
  line: number,
  character: number,
): boolean {
  return record.uri === uri && record.line === line && record.character === character;
}

/**
 * 判断位置是否落在记录的名字 token 内。
 * Whether a position falls inside a record's name token.
 *
 * 光标可能落在标识符中间；只比较起始列会漏掉自身记录，导致从实现跳回自身。
 * The cursor may sit inside the identifier rather than at its first character.
 *
 * @param record 符号记录 / Symbol record.
 * @param uri 规范文件 URI / Canonical file URI.
 * @param line 行（0-based）/ 0-based line.
 * @param character 列（0-based）/ 0-based character.
 * @returns 位于名字范围内时为 true / True when the position is inside the name.
 */
export function containsLocation(
  record: SymbolRecord,
  uri: string,
  line: number,
  character: number,
): boolean {
  if (record.uri !== uri || record.line !== line) {
    return false;
  }
  if (record.endLine !== record.line) {
    return character >= record.character;
  }
  return character >= record.character && character < Math.max(record.endCharacter, record.character + 1);
}

/**
 * 判断两个 scope 是否属于同一继承/命名空间链。
 * Whether two scopes belong to the same namespace/class chain.
 *
 * 实现处的 scope 可能带外层 namespace（`ui::Button`），而声明处可能只写
 * `Button`；也可能相反。只做字符串完全相等会漏掉这些情况。
 * Accepts exact, suffix, and prefix relationships between scopes.
 */
function scopesRelated(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.endsWith(`::${right}`) ||
    right.endsWith(`::${left}`) ||
    left.startsWith(`${right}::`) ||
    right.startsWith(`${left}::`)
  );
}

/** 是否是可声明/定义配对的函数类符号 / Whether the symbol is callable. */
function isCallable(record: SymbolRecord): boolean {
  return record.kind === 'function' || record.kind === 'method';
}

/**
 * 选择最终定义候选。
 * Select the final definition candidates.
 *
 * @param records Store 排序后的候选 / Store-ranked candidates.
 * @param self 光标所在的符号；没有时为 undefined / Symbol under the cursor, if any.
 * @param currentUri 当前文件规范 URI / Canonical current file URI.
 * @returns 过滤后的候选，顺序保持 Store 排序 / Filtered candidates in store order.
 */
export function selectDefinitionCandidates(
  records: SymbolRecord[],
  self: SymbolRecord | undefined,
  currentUri: string,
): SymbolRecord[] {
  const base = self ? records.filter((record) => record.id !== self.id) : records;
  if (base.length === 0) {
    return [];
  }
  // static / 匿名 namespace 符号不能跨文件使用；其他文件的同名 file-local
  // 候选不是合法目标，直接排除。全部被排除时宁可不跳。
  const locallyVisible = base.filter((record) => !record.fileLocal || record.uri === currentUri);
  if (locallyVisible.length === 0) {
    return [];
  }
  if (!self) {
    // 调用点没有自身记录：Store 已按模块/scope/同文件排序；
    // 这里只保留可跨文件访问的候选。
    return locallyVisible;
  }
  let candidates = locallyVisible;

  // 自身完整 scope（如 ui::Button）优先，排除其他 namespace/类的同名符号。
  if (self.scope) {
    const scoped = candidates.filter((record) => scopesRelated(record.scope, self.scope));
    if (scoped.length > 0) {
      candidates = scoped;
    }
  }

  // C++20 模块内同名类/方法很常见；同模块候选优先，避免跨模块乱跳。
  if (self.moduleName) {
    const sameModule = candidates.filter((record) => record.moduleName === self.moduleName);
    if (sameModule.length > 0) {
      candidates = sameModule;
    }
  }

  if (isCallable(self)) {
    // 函数实现与声明是成对关系：点击定义应去声明，点击声明应去定义。
    const desiredRole: SymbolRole = self.role === 'definition' ? 'declaration' : 'definition';

    // 先排除当前文件的重复声明/定义，再优先模块接口（.cppm/.ixx/.mpp）。
    const external = candidates.filter((record) => record.uri !== currentUri);
    if (external.length > 0) {
      candidates = external;
    }
    const moduleTargets = candidates.filter((record) => MODULE_INTERFACE_PATTERN.test(record.uri));
    if (moduleTargets.length > 0) {
      candidates = moduleTargets;
    }
    const roleMatches = candidates.filter((record) => record.role === desiredRole);
    if (roleMatches.length > 0) {
      candidates = roleMatches;
    }
  } else if (TYPE_KINDS.has(self.kind) && self.role === 'definition') {
    // 点击类型定义本身时，前向声明不是有意义的跳转目标；没有其他定义就不跳。
    const otherDefinitions = candidates.filter((record) => record.role === 'definition');
    if (otherDefinitions.length === 0) {
      return [];
    }
    candidates = otherDefinitions;
  }

  return candidates;
}
