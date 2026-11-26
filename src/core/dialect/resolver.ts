/**
 * @file 方言解析器：决定一个文件要不要遮罩、使用哪张词表。
 * Dialect resolver deciding whether a file is masked and with which word list.
 *
 * 职责 / Responsibilities:
 * - 合并方言模式、预设词表与用户追加的透明宏，按文件给出遮罩查找表。
 * - 文本不含任何候选词时不触发源码树探测。
 * 边界 / Boundaries:
 * - 不解析源码、不访问数据库；探测失败一律退回“不遮罩”。
 */

import { DIALECT_PRESETS, normalizeDialectMode } from './presets';
import { compileMaskLookup, maskTransparentMarkers, parseTransparentMacros } from './mask';
import type { MaskLookup } from './mask';
import { DialectDetector } from './detect';
import type { FileExists } from './detect';
import type { DialectMaskRules, DialectMode, SourceDialect } from './types';

/** 全部预设的并集，用来确定预筛子串 / Union of all presets, used to derive the pre-filter. */
const PRESET_LOOKUP = compileMaskLookup(DIALECT_PRESETS.kernel, DIALECT_PRESETS.uboot);

/**
 * 方言解析器 / Dialect resolver.
 *
 * 每个解析上下文（索引 Worker、每个解析 Worker）各持有一个实例；
 * 词表随配置编译，探测结果在实例内缓存。
 * One instance per parsing context; lookups are compiled per configuration.
 */
export class DialectResolver {
  private mode: DialectMode;
  private userRules: DialectMaskRules = { plain: [], call: [] };
  private userLookup: MaskLookup | undefined;
  /** 用户追加的不含预设子串的词，需要逐个预筛 / User tokens lacking the preset substring. */
  private userNeedles: string[] = [];
  /** 各源码树的合并词表 / Merged lookup per source tree. */
  private readonly lookups = new Map<SourceDialect, MaskLookup>();
  private readonly detector: DialectDetector;

  /**
   * 创建解析器 / Create a resolver.
   *
   * @param mode 方言模式 / Dialect mode.
   * @param transparentMacros 用户追加的透明宏 / Extra transparent macros.
   * @param fileExists 存在性判断，测试可注入 / Existence check, injectable in tests.
   * @param onTreeDetected 首次识别到源码树时的回调 / Callback for a newly detected tree root.
   */
  constructor(
    mode: DialectMode,
    transparentMacros: readonly string[],
    fileExists?: FileExists,
    onTreeDetected?: (root: string, dialect: SourceDialect) => void,
  ) {
    this.detector = new DialectDetector(fileExists, onTreeDetected);
    this.mode = 'auto';
    this.configure(mode, transparentMacros);
  }

  /**
   * 更新模式与用户词表 / Update the mode and user word list.
   *
   * 已识别的源码树保留；只有合并词表需要重新编译。
   * Detected trees are kept; only the merged lookups are recompiled.
   *
   * @param mode 方言模式 / Dialect mode.
   * @param transparentMacros 用户追加的透明宏 / Extra transparent macros.
   */
  configure(mode: unknown, transparentMacros: readonly string[] | undefined): void {
    this.mode = normalizeDialectMode(mode);
    this.userRules = parseTransparentMacros(transparentMacros ?? []);
    const user = compileMaskLookup(this.userRules);
    this.userLookup = user.empty ? undefined : user;
    this.userNeedles = [...this.userRules.plain, ...this.userRules.call].filter(
      (name) => !name.includes(PRESET_LOOKUP.needle),
    );
    this.lookups.clear();
  }

  /**
   * 解析一个文件的遮罩查找表 / Resolve the mask lookup for a file.
   *
   * @param filePath 文件绝对路径；非本地文件可省略 / Absolute file path, optional.
   * @param text 源码全文，用于预筛 / Full source text, used for pre-filtering.
   * @returns 查找表；不需要遮罩时为 undefined / Lookup, or undefined when nothing is masked.
   */
  async resolve(filePath: string | undefined, text: string): Promise<MaskLookup | undefined> {
    if (this.mode === 'none') {
      return this.userLookup;
    }
    if (this.mode !== 'auto') {
      return this.lookupFor(this.mode);
    }
    // 文本里没有任何候选词时不做探测：普通 C++ 文件因此不产生文件系统访问。
    if (!this.mayContain(text)) {
      return this.userLookup;
    }
    const dialect = await this.detector.detect(filePath);
    return dialect === 'none' ? this.userLookup : this.lookupFor(dialect);
  }

  /**
   * 返回遮罩后的文本 / Return the masked text.
   *
   * @param text 源码全文 / Full source text.
   * @param filePath 文件绝对路径；非本地文件可省略 / Absolute file path, optional.
   * @returns 等长的遮罩文本；不需要遮罩时返回原字符串 / Masked text, or the input.
   */
  async mask(text: string, filePath: string | undefined): Promise<string> {
    const lookup = await this.resolve(filePath, text);
    return lookup ? maskTransparentMarkers(text, lookup) : text;
  }

  /**
   * 取某源码树的合并词表 / Get the merged lookup of a source tree.
   *
   * @param dialect 源码树类型 / Source tree type.
   * @returns 预设与用户词表合并后的查找表 / Lookup merging the preset and user tokens.
   */
  private lookupFor(dialect: SourceDialect): MaskLookup {
    let lookup = this.lookups.get(dialect);
    if (!lookup) {
      lookup = compileMaskLookup(DIALECT_PRESETS[dialect], this.userRules);
      this.lookups.set(dialect, lookup);
    }
    return lookup;
  }

  /**
   * 文本是否可能含候选词 / Whether a text may contain any candidate token.
   *
   * @param text 源码全文 / Full source text.
   * @returns 含预设子串或某个用户词时为 true / True when a preset substring or user token appears.
   */
  private mayContain(text: string): boolean {
    if (PRESET_LOOKUP.needle === '' || text.includes(PRESET_LOOKUP.needle)) {
      return true;
    }
    return this.userNeedles.some((needle) => text.includes(needle));
  }
}
