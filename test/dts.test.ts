/**
 * @file Device Tree 测试：覆盖节点、标签、`&label` 引用、include 与高亮标记。
 * Device-tree tests covering nodes, labels, references, includes, and tokens.
 *
 * 职责 / Responsibilities:
 * - 用纯函数验证 dts/dtsi 的行级解析结果与位置。
 *
 * 边界 / Boundaries:
 * - 不访问文件系统与数据库；不测试 VS Code Provider。
 */

import { describe, expect, it } from 'vitest';
import { analyzeDts, extractDtsSymbols, isDtsFile } from '../src/core/dts';

const DTS = `// board dts
#include "rk3566.dtsi"

/ {
	model = "Rockchip RK3566";
	#address-cells = <2>;

	aliases {
		serial0 = &uart0;
	};

	uart0: serial@fdd50000 {
		compatible = "rockchip,rk3566-uart";
		reg = <0x0 0xfdd50000 0x0 0x100>;
		status = "okay";
	};
};

&uart0 {
	status = "disabled";
};
`;

const URI = 'file:///board.dts';

describe('isDtsFile', () => {
  it('recognizes dts and dtsi only', () => {
    expect(isDtsFile('/ws/board.dts')).toBe(true);
    expect(isDtsFile('/ws/board.DTSI')).toBe(true);
    expect(isDtsFile('/ws/board.c')).toBe(false);
    expect(isDtsFile('/ws/dts.h')).toBe(false);
  });
});

describe('analyzeDts', () => {
  it('extracts nodes, labels, includes, folds, and brace balance', () => {
    const analysis = analyzeDts(DTS, URI);
    const names = analysis.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`);

    expect(names).toContain('dts_node:serial@fdd50000');
    expect(names).toContain('dts_node:aliases');
    expect(names).toContain('dts_label:uart0');
    // 引用节点 `&uart0 {` 不产生节点符号。
    expect(names).not.toContain('dts_node:&uart0');
    expect(analysis.includes.map((include) => include.name)).toEqual(['rk3566.dtsi']);
    expect(analysis.includes[0]?.quoted).toBe(true);
    expect(analysis.parseErrors).toBe(0);
    expect(analysis.folds.length).toBeGreaterThanOrEqual(3);
  });

  it('records scopes and positions for jump targets', () => {
    const analysis = analyzeDts(DTS, URI);
    const label = analysis.symbols.find((symbol) => symbol.name === 'uart0');
    expect(label?.kind).toBe('dts_label');
    expect(label?.scope).toBe('/');
    const lines = DTS.split('\n');
    expect(lines[label!.line]!.slice(label!.character, label!.character + label!.name.length)).toBe(
      'uart0',
    );

    const node = analysis.symbols.find((symbol) => symbol.name === 'serial@fdd50000');
    expect(node?.scope).toBe('/');
    expect(node?.qualifiedName).toBe('/serial@fdd50000');
  });

  it('reports unbalanced braces', () => {
    const analysis = analyzeDts('/ {\n\tfoo {\n', 'file:///broken.dts');
    expect(analysis.parseErrors).toBe(1);
  });

  it('marks labels, nodes, properties, references, comments, and strings', () => {
    const analysis = analyzeDts(DTS, URI);
    const types = new Set(analysis.tokens.map((token) => token.tokenType));
    for (const expected of ['comment', 'string', 'property', 'type', 'namespace', 'function', 'number']) {
      expect(types.has(expected as never)).toBe(true);
    }
    // 引用 `&uart0` 的标记覆盖 & 与名字。
    const reference = analysis.tokens.find(
      (token) => token.tokenType === 'function' && token.line === 8,
    );
    expect(reference?.length).toBe(6);
    // 标记按行列升序且不重叠。
    for (let index = 1; index < analysis.tokens.length; index++) {
      const previous = analysis.tokens[index - 1]!;
      const current = analysis.tokens[index]!;
      const ordered =
        current.line > previous.line ||
        (current.line === previous.line && current.character >= previous.character + previous.length);
      expect(ordered).toBe(true);
    }
  });
});

describe('extractDtsSymbols', () => {
  it('returns indexable symbols without C++ module data', () => {
    const result = extractDtsSymbols(DTS, URI);
    expect(result.moduleName).toBe('');
    expect(result.imports).toEqual([]);
    expect(result.symbols.every((symbol) => symbol.role === 'definition')).toBe(true);
    expect(result.symbols.every((symbol) => symbol.moduleName === '')).toBe(true);
    expect(result.parseErrors).toBe(0);
  });
});
