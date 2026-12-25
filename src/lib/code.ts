import { Section, Symbol } from './types.js';

/**
 * A function whose instructions differ between two builds
 */
export interface CodeChange {
  name: string;
  oldCount: number;
  newCount: number;
  oldInstruction: string;
  newInstruction: string;
}

/**
 * How an instruction reads memory: how many bytes, and whether they're a floating point number
 */
interface Read {
  width: number;
  float: boolean;
}

// Several symbols can share an address in one build and not in the next, so an address in an instruction
// is kept as every name it goes by, between these marks.
const ADDRESS = '\x01';
const OR = '\x02';

/**
 * Says what's at an address. The linker moves things around in every build, so instructions are
 * compared by what they point at.
 */
export class AddressBook {
  private symbols: Array<{ start: bigint; end: bigint; name: string; code: boolean }>;
  private labels = new Map<bigint, string[]>();
  private sections: Array<{ start: bigint; end: bigint; section: Section }>;

  constructor(
    symbols: Symbol[],
    sections: Section[],
    private file: Buffer
  ) {
    const span = (address: string, size: number) => {
      const start = BigInt(`0x${address}`);
      return { start, end: start + BigInt(size) };
    };
    this.symbols = symbols
      .filter(s => s.size > 0)
      .map(s => ({ ...span(s.address, s.size), name: s.name, code: /[TtWwi]/.test(s.type) }))
      .sort((a, b) => (a.start < b.start ? -1 : 1));
    // Symbols without a size mark a place. The ones that start with $ are the assembler's notes to itself.
    for (const { address, size, name } of symbols) {
      if (size > 0 || name.startsWith('$')) continue;
      const { start } = span(address, 0);
      this.labels.set(start, [...(this.labels.get(start) ?? []), `<${name}>`]);
    }
    this.sections = sections
      .filter(s => s.flags.includes('A'))
      .map(s => ({ ...span(s.address, s.size), section: s }));
  }

  /**
   * Name what's at an address, or return null when it isn't an address of anything. Constants have no
   * symbol, so a string comes back as its text, and a number as its value when an instruction reads it.
   */
  lookUp(address: bigint, read?: Read): string | null {
    const names = this.namesAt(address, read);
    return names.length > 0 ? ADDRESS + names.join(OR) + ADDRESS : null;
  }

  private namesAt(address: bigint, read?: Read): string[] {
    const labels = this.labels.get(address) ?? [];

    let low = 0;
    let high = this.symbols.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.symbols[middle].start <= address) low = middle + 1;
      else high = middle;
    }
    const symbol = this.symbols[low - 1];
    if (symbol && address < symbol.end) {
      const offset = address - symbol.start;
      if (offset === 0n) return [`<${symbol.name}>`, ...labels];
      // Nothing points into the middle of a function, so that's a number that happens to look like an address.
      return symbol.code ? labels : [`<${symbol.name}+0x${offset.toString(16)}>`, ...labels];
    }

    const found = this.sections.find(s => address >= s.start && address < s.end);
    if (!found || found.section.flags.includes('X')) return labels;
    const { name, type, flags, offset } = found.section;
    if (type === 'PROGBITS' && !flags.includes('W')) {
      const at = parseInt(offset, 16) + Number(address - found.start);
      if (read) return [`<${name} ${this.value(at, read)}>`];
      const text = this.file.toString('latin1', at, at + 200).match(/^[\t\n -~]+(?=\0|$)/);
      if (text) return [JSON.stringify(text[0])];
    }
    return labels.length > 0 ? labels : [`<${name}>`];
  }

  private value(at: number, { width, float }: Read): string {
    if (float) return String(width === 4 ? this.file.readFloatLE(at) : this.file.readDoubleLE(at));
    return this.file.toString('hex', at, at + width);
  }
}

// In bytes, by the name x86 gives the width or by the letter of an ARM64 register
const WIDTHS: Record<string, number> = {
  BYTE: 1, WORD: 2, DWORD: 4, QWORD: 8, XMMWORD: 16, YMMWORD: 32, ZMMWORD: 64,
  b: 1, h: 2, s: 4, w: 4, d: 8, x: 8, q: 16,
};

/**
 * How an instruction reads memory. x86 marks floating point with ss or sd at the end of its name, and
 * ARM64 does it with the register.
 */
function readBy(instruction: string): Read | undefined {
  const [, x86Float, x86Width] = instruction.match(/^\w*?(s[sd])? .*?\b(\w+) PTR/) ?? [];
  const [, armRegister] = instruction.match(/^ldr\w* ([a-z])\d+, \[/) ?? [];
  const width = WIDTHS[x86Width ?? armRegister];
  if (!width) return undefined;
  return { width, float: Boolean(x86Float) || armRegister === 's' || armRegister === 'd' };
}

// ARM64 instructions that only read their first register. Every other one writes to it.
const KEEPS_FIRST_REGISTER = /^(st|cmp|cmn|tst|ccm|cb|tb|b\b|ret|prfm|msr)/;

// Which registers hold the address of a page
type Pages = Map<string, bigint>;

/**
 * Rewrites the instructions of one function so the same code reads the same wherever the linker put it
 */
class Normalizer {
  // ARM64 gets at a variable in two steps, a 4 KB page and then an offset into it.
  private pages: Pages = new Map();
  // The pages at the start of code that's only reached by a jump, by its address
  private atTarget = new Map<string, Pages>();
  private atTable: Pages | null = null;
  private jumped = false;

  constructor(
    private book: AddressBook,
    private fixed: boolean
  ) {}

  rewrite(address: string, instruction: string): string {
    const arriving = this.atTarget.get(address);
    if (arriving) this.pages = new Map(this.jumped ? arriving : [...this.pages, ...arriving]);
    else if (this.jumped && this.atTable) this.pages = new Map(this.atTable);

    const text = this.resolve(instruction);

    const target = instruction.match(/^(?:b|b\.\w+|cbn?z|tbn?z)\s.*?([0-9a-f]+) </);
    if (target) this.atTarget.set(target[1], new Map(this.pages));
    if (/^br\s/.test(instruction)) this.atTable = new Map(this.pages);
    this.jumped = /^(b|br|ret)\b(?!\.)/.test(instruction);
    return text;
  }

  private resolve(instruction: string): string {
    const [, code, target] = instruction
      .replace(/\s+(\/\/|[;@]) .*$/, '')
      .replace(/\s+/g, ' ')
      .match(/^(.*?)(?: # ([0-9a-f]+)\b.*)?$/)!;

    // x86 gives the distance from the instruction, and objdump adds the address that works out to.
    if (target) {
      const name = this.book.lookUp(BigInt(`0x${target}`), readBy(code)) ?? '<?>';
      return code.replace(/\brip[+-]0x[0-9a-f]+/, () => `rip+${name}`);
    }

    const page = code.match(/^adrp (x\d+), ([0-9a-f]+)/);
    if (page) {
      this.pages.set(page[1], BigInt(`0x${page[2]}`));
      return `adrp ${page[1]}`;
    }
    const text = this.pages.size > 0 ? this.resolvePages(code) : code;

    const branch = text.match(/^(.*?)(?:0x)?[0-9a-f]+ (<.+>)$/);
    if (branch) return branch[1] + branch[2];

    // A program linked at a fixed address can hold whole addresses. Below 64 KB it's just a number.
    if (!this.fixed) return text;
    return text.replace(/(?<![\w#-])0x[0-9a-f]{5,16}\b/g, number => this.book.lookUp(BigInt(number)) ?? number);
  }

  private resolvePages(code: string): string {
    const name = (register: string, offset = '0', read?: Read): string | null => {
      const page = this.pages.get(register);
      return page === undefined ? null : this.book.lookUp(page + BigInt(offset), read) ?? '<?>';
    };
    const resolved = code
      .replace(/^(add \w+, (x\d+), )#(\w+)$/, (all, start, from, offset) => {
        const target = name(from, offset);
        return target ? start + target : all;
      })
      .replace(/^(\S+ .*)\[(x\d+)(?:, #(\d+))?\]$/, (all, start, from, offset) => {
        const target = name(from, offset, readBy(code));
        return target ? `${start}[${target}]` : all;
      });

    if (/^blr? /.test(code)) {
      this.pages.delete('x0');
    } else if (!KEEPS_FIRST_REGISTER.test(code)) {
      const written = code.match(/^ldp\w* [wx](\d+), [wx](\d+)/) ?? code.match(/^\S+ [wx](\d+)/) ?? [];
      for (const number of written.slice(1)) this.pages.delete(`x${number}`);
    }
    return resolved;
  }
}

// What the assembler puts between functions so the next one starts on a round address.
const PADDING = /^(nop|xchg ax,ax|cs nop|data16|int3|udf|\.inst)/;

/**
 * Split `objdump -d --no-show-raw-insn` output into functions, with their instructions made comparable
 *
 * @param fixed Whether the program is linked at a fixed address (ELF type EXEC)
 */
export function parseCode(disassembly: string, book: AddressBook, fixed: boolean): Map<string, string[]> {
  const functions = new Map<string, string[]>();
  let normalizer = new Normalizer(book, fixed);
  let code: string[] | null = null;
  let stubs = false;

  for (const line of disassembly.split('\n')) {
    // The linker writes the .plt sections, one stub for each imported function.
    const section = line.match(/^Disassembly of section (.+):$/);
    if (section) {
      stubs = /^\.i?plt/.test(section[1]);
      code = null;
      continue;
    }

    const header = line.match(/^[0-9a-f]+ <(.+)>:$/);
    if (header && !stubs) {
      // Two source files can each have a static function with the same name.
      let name = header[1];
      for (let n = 2; functions.has(name); n++) name = `${header[1]} (${n})`;
      code = [];
      functions.set(name, code);
      normalizer = new Normalizer(book, fixed);
      continue;
    }

    const instruction = line.match(/^\s*([0-9a-f]+):\s+(.+)$/);
    if (instruction && code) code.push(normalizer.rewrite(instruction[1], instruction[2]));
  }

  for (const instructions of functions.values()) {
    while (PADDING.test(instructions.at(-1) ?? '')) instructions.pop();
  }
  return functions;
}

function sameInstruction(a = '', b = ''): boolean {
  if (a === b) return true;
  const partsA = a.split(ADDRESS);
  const partsB = b.split(ADDRESS);
  return (
    partsA.length === partsB.length &&
    partsA.every((part, i) => {
      if (i % 2 === 0) return part === partsB[i];
      const names = partsB[i].split(OR);
      return part.split(OR).some(name => names.includes(name));
    })
  );
}

/**
 * An instruction as a person reads it, with one name for each address
 */
export function showInstruction(instruction: string): string {
  return instruction.split(ADDRESS).map((part, i) => (i % 2 ? part.split(OR)[0] : part)).join('');
}

/**
 * List the functions that are in both builds and differ, with the first instruction that does
 */
export function diffCode(oldCode: Map<string, string[]>, newCode: Map<string, string[]>): CodeChange[] {
  const changes: CodeChange[] = [];
  for (const [name, before] of oldCode) {
    const after = newCode.get(name);
    if (!after) continue;
    const longest = before.length > after.length ? before : after;
    const i = longest.findIndex((_, n) => !sameInstruction(before[n], after[n]));
    if (i < 0) continue;
    changes.push({
      name,
      oldCount: before.length,
      newCount: after.length,
      oldInstruction: showInstruction(before[i] ?? '(end)'),
      newInstruction: showInstruction(after[i] ?? '(end)'),
    });
  }
  return changes;
}
