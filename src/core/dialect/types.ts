/**
 * @file 方言类型：源码方言模式、可识别的源码树与透明宏遮罩规则。
 * Dialect types for source-tree modes, recognized trees, and transparent-macro rules.
 *
 * 职责 / Responsibilities:
 * - 定义方言模式、源码树类型与遮罩规则的数据结构。
 * 边界 / Boundaries:
 * - 不包含词表、探测或遮罩逻辑，不依赖 vscode。
 */

/**
 * 方言模式 / Dialect mode.
 *
 * - `auto`：按文件所在的源码树识别，识别不出时不做任何处理；
 * - `kernel` / `uboot`：对所有文件强制使用对应预设；
 * - `none`：关闭预设，只保留用户追加的透明宏。
 * `auto` detects per file and leaves unknown trees untouched.
 */
export type DialectMode = 'auto' | 'kernel' | 'uboot' | 'none';

/** 可识别的源码树类型 / Recognized source trees. */
export type SourceDialect = 'kernel' | 'uboot';

/**
 * 透明宏遮罩规则 / Transparent-macro mask rules.
 *
 * 两类宏都按整词匹配，并且只把原字符替换成等长空格：
 * - `plain`：只遮宏名本身；
 * - `call`：宏名后紧跟 `(...)` 时，把括号参数一并遮掉。
 * Both lists match whole words and only replace characters with spaces.
 */
export interface DialectMaskRules {
  /** 只遮宏名的透明宏 / Macros masked on their own. */
  plain: string[];
  /** 宏名连同其后括号参数一起遮的宏 / Macros masked together with their argument list. */
  call: string[];
}
