import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Binutils } from '../lib/binutils.js';
import { AddressBook, diffCode, parseCode } from '../lib/code.js';
import { parseReadelfHeader, parseReadelfSections } from '../lib/parser.js';
import { diffSymbols, diffSections, filterSymbols, filterDefinedSymbols, sameSizeOtherBytes } from '../lib/differ.js';
import { formatBytes, formatSizeChange, formatPercent, formatTable } from '../utils/format.js';
import { READ_ONLY, reply } from './reply.js';

// Functions listed by compare_binaries before it says how many more there are
const MAX_CHANGES = 50;

async function readBuild(binutils: Binutils, path: string) {
  const [header, sections, { symbols, note }, bytes] = await Promise.all([
    binutils.readelf(path, ['-h']).then(parseReadelfHeader),
    binutils.readelf(path, ['-S', '-W']).then(parseReadelfSections),
    binutils.symbols(path),
    binutils.read(path),
  ]);
  return { path, header, sections, symbols, note, bytes };
}

type Build = Awaited<ReturnType<typeof readBuild>>;

function reportBytes(a: Build, b: Build, sections: RegExp): string {
  const names = sameSizeOtherBytes(a, b).filter(name => sections.test(name));
  if (names.length === 0) return '';
  return `Same size, different bytes: ${names.join(', ')}. (A stored address that moved is enough for that.)\n\n`;
}

/**
 * The part of the report about what's inside, and not just how big it is
 */
async function reportContents(binutils: Binutils, a: Build, b: Build): Promise<string> {
  const notCompared = (why: string) =>
    `### Code\n\nNot compared function by function. ${why}\n\n${reportBytes(a, b, /^\.(text|rodata|data)/)}`;

  const stripped = [a, b].find(build => build.note);
  if (stripped) return notCompared(`${stripped.path} is stripped, so there are no names to go by.`);
  if (a.header.machine !== b.header.machine) return notCompared('They were built for different processors.');
  try {
    const [codeA, codeB] = await Promise.all([a, b].map(async build => {
      const output = await binutils.disassemble(build.path, ['--no-show-raw-insn', '--disassembler-options=intel']);
      const book = new AddressBook(build.symbols, build.sections, build.bytes);
      return parseCode(output, book, build.header.type.startsWith('EXEC'));
    }));
    const changes = diffCode(codeA, codeB);
    const rows = changes.slice(0, MAX_CHANGES).map(c => [
      c.name,
      c.oldCount === c.newCount ? `${c.newCount}` : `${c.oldCount} -> ${c.newCount}`,
      c.oldInstruction,
      c.newInstruction,
    ]);
    let result = `### Functions whose code changed: ${changes.length}\n\n`;
    if (rows.length > 0) {
      result += formatTable(['Function', 'Instructions', 'First difference, old', 'New'], rows) + '\n\n';
    }
    if (changes.length > MAX_CHANGES) result += `_... and ${changes.length - MAX_CHANGES} more_\n\n`;
    return result + reportBytes(a, b, /^\.(rodata|data)/);
  } catch (error) {
    return notCompared(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Register comparison tools with the MCP server
 */
export function registerCompareTools(server: McpServer, binutils: Binutils): void {
  // compare_binaries - High-level comparison
  server.tool(
    'compare_binaries',
    'Compare two builds of a program and say what changed: the functions whose code is different, with the first instruction that differs, then sizes, and added and removed symbols. Reads both files and changes nothing.',
    {
      binary_a: z.string().describe('Path to first (old) binary'),
      binary_b: z.string().describe('Path to second (new) binary'),
    },
    READ_ONLY,
    ({ binary_a, binary_b }) =>
      reply('comparing binaries', async () => {
        const [a, b] = await Promise.all([readBuild(binutils, binary_a), readBuild(binutils, binary_b)]);

        const symbolDiff = diffSymbols(filterDefinedSymbols(a.symbols), filterDefinedSymbols(b.symbols));

        // Get function counts
        const functionsA = a.symbols.filter(s => s.type === 'T' || s.type === 't');
        const functionsB = b.symbols.filter(s => s.type === 'T' || s.type === 't');

        // Calculate total sizes
        const textA = a.sections.find(s => s.name === '.text')?.size ?? 0;
        const textB = b.sections.find(s => s.name === '.text')?.size ?? 0;
        const totalA = a.sections.reduce((sum, s) => sum + s.size, 0);
        const totalB = b.sections.reduce((sum, s) => sum + s.size, 0);

        const sizeChange = totalB - totalA;
        const percentChange = totalA > 0 ? (sizeChange / totalA) * 100 : 0;
        const textChange = textB - textA;
        const textPercentChange = textA > 0 ? (textChange / textA) * 100 : 0;

        let result = `## Binary Comparison\n\n`;
        result += `| | Old | New |\n`;
        result += `|---|---|---|\n`;
        result += `| **File** | ${binary_a} | ${binary_b} |\n`;
        result += `| **Architecture** | ${a.header.machine} | ${b.header.machine} |\n`;
        result += `| **Format** | ${a.header.format} | ${b.header.format} |\n\n`;

        if (a.bytes.equals(b.bytes)) return `${result}The two files are identical.\n`;

        result += await reportContents(binutils, a, b);

        result += `### Size Changes\n\n`;
        result += `| Metric | Old | New | Change |\n`;
        result += `|--------|-----|-----|--------|\n`;
        result += `| Total Size | ${formatBytes(totalA)} | ${formatBytes(totalB)} | ${formatSizeChange(sizeChange)} (${formatPercent(percentChange)}) |\n`;
        result += `| .text (code) | ${formatBytes(textA)} | ${formatBytes(textB)} | ${formatSizeChange(textChange)} (${formatPercent(textPercentChange)}) |\n`;
        result += `| Functions | ${functionsA.length} | ${functionsB.length} | ${functionsB.length - functionsA.length >= 0 ? '+' : ''}${functionsB.length - functionsA.length} |\n\n`;

        result += `### Symbol Summary\n\n`;
        result += a.note + b.note;
        result += `- **Added**: ${symbolDiff.summary.totalAdded} symbols\n`;
        result += `- **Removed**: ${symbolDiff.summary.totalRemoved} symbols\n`;
        result += `- **Resized**: ${symbolDiff.summary.totalModified} symbols\n`;
        result += `- **Net size change**: ${formatSizeChange(symbolDiff.summary.netSizeChange)}\n\n`;

        // Show top changes
        if (symbolDiff.modified.length > 0) {
          result += `### Top Size Changes\n\n`;
          const topChanges = symbolDiff.modified.slice(0, 10);
          const rows = topChanges.map(m => [
            m.name,
            formatBytes(m.oldSize),
            formatBytes(m.newSize),
            formatSizeChange(m.sizeChange),
          ]);
          result += formatTable(['Symbol', 'Old', 'New', 'Change'], rows);
        }

        if (symbolDiff.added.length > 0) {
          result += `\n\n### New Symbols (top 10)\n\n`;
          const topAdded = symbolDiff.added.sort((a, b) => b.size - a.size).slice(0, 10);
          const rows = topAdded.map(s => [s.name, formatBytes(s.size)]);
          result += formatTable(['Symbol', 'Size'], rows);
        }

        if (symbolDiff.removed.length > 0) {
          result += `\n\n### Removed Symbols (top 10)\n\n`;
          const topRemoved = symbolDiff.removed.sort((a, b) => b.size - a.size).slice(0, 10);
          const rows = topRemoved.map(s => [s.name, formatBytes(s.size)]);
          result += formatTable(['Symbol', 'Size'], rows);
        }

        return result;
      })
  );

  // diff_symbols - Detailed symbol diff
  server.tool(
    'diff_symbols',
    'List the symbols that were added, removed or resized between two binaries. It goes by name and size. To see code that changed without changing size, use compare_binaries. Reads both files and changes nothing.',
    {
      binary_a: z.string().describe('Path to first (old) binary'),
      binary_b: z.string().describe('Path to second (new) binary'),
      symbol_type: z
        .enum(['function', 'object', 'all'])
        .optional()
        .default('all')
        .describe('Filter by symbol type'),
    },
    READ_ONLY,
    ({ binary_a, binary_b, symbol_type }) =>
      reply('diffing symbols', async () => {
        const [a, b] = await Promise.all([binutils.symbols(binary_a), binutils.symbols(binary_b)]);
        const diff = diffSymbols(
          filterSymbols(filterDefinedSymbols(a.symbols), symbol_type),
          filterSymbols(filterDefinedSymbols(b.symbols), symbol_type)
        );

        let result = `## Symbol Diff: ${binary_a} → ${binary_b}\n\n`;
        result += a.note + b.note;
        result += `Filter: **${symbol_type}**\n\n`;

        result += `### Summary\n`;
        result += `- Added: ${diff.summary.totalAdded}\n`;
        result += `- Removed: ${diff.summary.totalRemoved}\n`;
        result += `- Resized: ${diff.summary.totalModified}\n`;
        result += `- Net size change: ${formatSizeChange(diff.summary.netSizeChange)}\n\n`;

        if (diff.modified.length > 0) {
          result += `### Resized Symbols (${diff.modified.length})\n\n`;
          const rows = diff.modified.slice(0, 50).map(m => [
            m.name,
            formatBytes(m.oldSize),
            formatBytes(m.newSize),
            formatSizeChange(m.sizeChange),
            formatPercent(m.percentChange),
          ]);
          result += formatTable(['Symbol', 'Old Size', 'New Size', 'Change', '%'], rows);

          if (diff.modified.length > 50) {
            result += `\n_... and ${diff.modified.length - 50} more_`;
          }
        }

        if (diff.added.length > 0) {
          result += `\n\n### Added Symbols (${diff.added.length})\n\n`;
          const sortedAdded = [...diff.added].sort((a, b) => b.size - a.size);
          const rows = sortedAdded.slice(0, 50).map(s => [s.name, formatBytes(s.size)]);
          result += formatTable(['Symbol', 'Size'], rows);

          if (diff.added.length > 50) {
            result += `\n_... and ${diff.added.length - 50} more_`;
          }
        }

        if (diff.removed.length > 0) {
          result += `\n\n### Removed Symbols (${diff.removed.length})\n\n`;
          const sortedRemoved = [...diff.removed].sort((a, b) => b.size - a.size);
          const rows = sortedRemoved.slice(0, 50).map(s => [s.name, formatBytes(s.size)]);
          result += formatTable(['Symbol', 'Size'], rows);

          if (diff.removed.length > 50) {
            result += `\n_... and ${diff.removed.length - 50} more_`;
          }
        }

        return result;
      })
  );

  // diff_sections - Section comparison
  server.tool(
    'diff_sections',
    'Compare the sections of two binaries: added, removed, resized, and the ones whose bytes differ at the same size. Reads both files and changes nothing.',
    {
      binary_a: z.string().describe('Path to first (old) binary'),
      binary_b: z.string().describe('Path to second (new) binary'),
    },
    READ_ONLY,
    ({ binary_a, binary_b }) =>
      reply('diffing sections', async () => {
        const [a, b] = await Promise.all(
          [binary_a, binary_b].map(async path => ({
            sections: parseReadelfSections(await binutils.readelf(path, ['-S', '-W'])),
            bytes: await binutils.read(path),
          }))
        );
        const diff = diffSections(a.sections, b.sections);
        const otherBytes = sameSizeOtherBytes(a, b);

        let result = `## Section Diff: ${binary_a} → ${binary_b}\n\n`;

        result += `### Summary\n`;
        result += `- Added sections: ${diff.summary.totalAdded}\n`;
        result += `- Removed sections: ${diff.summary.totalRemoved}\n`;
        result += `- Resized sections: ${diff.summary.totalModified}\n`;
        result += `- Same size, different bytes: ${otherBytes.join(', ') || 'none'}\n`;
        result += `- Net size change: ${formatSizeChange(diff.summary.netSizeChange)}\n\n`;

        if (diff.modified.length > 0) {
          result += `### Resized Sections\n\n`;
          const rows = diff.modified.map(m => [
            m.name,
            formatBytes(m.oldSize),
            formatBytes(m.newSize),
            formatSizeChange(m.sizeChange),
            formatPercent(m.percentChange),
          ]);
          result += formatTable(['Section', 'Old Size', 'New Size', 'Change', '%'], rows);
        }

        if (diff.added.length > 0) {
          result += `\n\n### Added Sections\n\n`;
          const rows = diff.added.map(s => [s.name, s.type, formatBytes(s.size)]);
          result += formatTable(['Section', 'Type', 'Size'], rows);
        }

        if (diff.removed.length > 0) {
          result += `\n\n### Removed Sections\n\n`;
          const rows = diff.removed.map(s => [s.name, s.type, formatBytes(s.size)]);
          result += formatTable(['Section', 'Type', 'Size'], rows);
        }

        return result;
      })
  );

  // hexdump_section - Hex dump of a section
  server.tool(
    'hexdump_section',
    'Get a hex dump of a specific section or address range. Reads the file and changes nothing.',
    {
      binary_path: z.string().describe('Path to the binary file'),
      section: z.string().optional().describe('Section name (e.g., .text, .data)'),
      start_address: z
        .string()
        .regex(/^(0x)?[0-9a-fA-F]{1,16}$/, 'Write the address in hex, like 0x401000.')
        .optional()
        .describe('Start address (hex)'),
      length: z.number().int().min(1).max(16384).optional().default(256).describe('Number of bytes to dump (1-16384)'),
    },
    READ_ONLY,
    ({ binary_path, section, start_address, length }) =>
      reply('dumping section', async () => {
        const args = ['-s'];
        let start = start_address ? BigInt(`0x${start_address.replace(/^0x/i, '')}`) : undefined;

        if (section) {
          const sections = parseReadelfSections(await binutils.readelf(binary_path, ['-S', '-W']));
          const found = sections.find(s => s.name === section);
          if (!found) {
            throw new Error(`There's no section called ${section}. It has ${sections.map(s => s.name).join(', ')}.`);
          }
          args.push(`--section=${section}`);
          start ??= BigInt(`0x${found.address}`);
        }
        if (start !== undefined) {
          args.push(`--start-address=${start}`, `--stop-address=${start + BigInt(length)}`);
        }

        // A heading for each section, then rows of 16 bytes
        const lines = (await binutils.objdump(binary_path, args)).split('\n');
        const rows = lines.filter(l => /^(Contents of section| [0-9a-f]+ )/.test(l));
        const dump: string[] = [];
        let left = Math.ceil(length / 16);
        for (const row of rows) {
          if (left === 0) break;
          if (row.startsWith(' ')) left--;
          dump.push(row);
        }

        const what = section ? `${binary_path} (section: ${section})` : binary_path;
        if (dump.length === 0) {
          return `## Hex Dump: ${what}\n\nThere are no bytes at that address.\n`;
        }
        return `## Hex Dump: ${what}\n\n\`\`\`\n${dump.join('\n')}\n\`\`\``;
      })
  );
}
