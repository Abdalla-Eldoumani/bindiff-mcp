// Runs the built server on programs compiled here, and checks its answers against nm and the files themselves.

import { execFileSync } from 'child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHOP = readFileSync(path.join(ROOT, 'tests/fixtures/shop.c'), 'utf8');

const COMPILERS = { 'x86-64': 'gcc', ARM64: 'aarch64-linux-gnu-gcc' };

const hasCompilers = Object.values(COMPILERS).every(compiler => {
  try {
    execFileSync(compiler, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});
if (process.env.CI && !hasCompilers) throw new Error('These tests need gcc and aarch64-linux-gnu-gcc.');

// Change the source, and fail when there was nothing to change.
function edit(source: string, from: string, to: string): string {
  if (!source.includes(from)) throw new Error(`Not in shop.c: ${from}`);
  return source.replace(from, to);
}

const VERSIONS = {
  old: SHOP,
  // the two smallest mistakes there are
  new: edit(edit(SHOP, 'amount <= balance', 'amount < balance'), 'price * 10', 'price * 5'),
  greeting: edit(SHOP, 'welcome to the shop', 'welcome to the bank'),
  moved: edit(SHOP, 'int can_withdraw', 'int spare[9];\nint unused(void) { return 7; }\n\nint can_withdraw'),
  taxed: edit(
    edit(SHOP, 'double with_tip', 'int with_tax(int price) {\n    puts("tax");\n    return price * 21 / 20;\n}\n\ndouble with_tip'),
    'price_after_discount(200);',
    'with_tax(price_after_discount(200));'
  ),
};

type Reply = { text: string; isError: boolean };

async function connect(env: Record<string, string> = {}, cwd = ROOT) {
  const client = new Client({ name: 'tests', version: '0.0.1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'dist/index.js')],
      env: { ...(process.env as Record<string, string>), ...env },
      cwd,
      stderr: 'ignore',
    })
  );
  const call = async (name: string, args: Record<string, unknown>): Promise<Reply> => {
    const result = await client.callTool({ name, arguments: args });
    return { text: (result.content as [{ text: string }])[0].text, isError: Boolean(result.isError) };
  };
  return { client, call };
}

// The rows of compare_binaries' first table, as [function, instructions, old, new]
function changed(report: string): string[][] {
  const [, table = ''] = report.split('### Functions whose code changed: ');
  const rows = table.split('###')[0].split('\n').filter(line => line.startsWith('| '));
  return rows.slice(2).map(row => row.split(' | ').map(cell => cell.replace(/^\| | \|$/g, '').trim()));
}

describe.skipIf(!hasCompilers)('the server', () => {
  let dir: string;
  let server: Awaited<ReturnType<typeof connect>>;
  const file = (name: string) => path.join(dir, name);

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'bindiff-'));
    for (const [version, source] of Object.entries(VERSIONS)) {
      writeFileSync(file(`${version}.c`), source);
      for (const [target, compiler] of Object.entries(COMPILERS)) {
        execFileSync(compiler, ['-O0', '-o', file(`${version}.${target}`), file(`${version}.c`)]);
        execFileSync(compiler, ['-O2', '-o', file(`${version}.${target}.fast`), file(`${version}.c`)]);
      }
    }
    server = await connect();
  }, 60_000);

  afterAll(async () => {
    await server?.client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe.each(Object.keys(COMPILERS))('comparing %s builds', target => {
    const compare = async (version: string, fast = '') => {
      const files = { binary_a: file(`old.${target}${fast}`), binary_b: file(`${version}.${target}${fast}`) };
      return (await server.call('compare_binaries', files)).text;
    };

    it('names exactly the two functions that were edited, whose sizes are the same', async () => {
      const report = await compare('new');
      expect(changed(report).map(([name]) => name)).toEqual(['can_withdraw', 'price_after_discount']);
      expect(report).toContain('**Resized**: 0');
    });

    it.each(['', '.fast'])('names only the caller when a function is added in the middle%s', async fast => {
      const report = await compare('taxed', fast);
      expect(changed(report).map(([name]) => name)).toEqual(['main']);
      expect(report).toContain('| with_tax |');
    });

    it.each(['', '.fast'])('says nothing changed when code and data only moved%s', async fast => {
      expect(await compare('moved', fast)).toContain('Functions whose code changed: 0');
    });

    it('shows the text when only a message changed', async () => {
      const [[name, , before, after]] = changed(await compare('greeting'));
      expect(name).toBe('greet');
      expect(before).toContain('"welcome to the shop"');
      expect(after).toContain('"welcome to the bank"');
    });

    it('disassembles a function', async () => {
      const args = { binary_path: file(`old.${target}`), function_name: 'can_withdraw' };
      const { text } = await server.call('disassemble_function', args);
      expect(text).toMatch(/<can_withdraw>:\n(.+\n)+.*\bret/);
    });
  });

  it('says when an ARM64 file needs a tool that is missing', async () => {
    const bin = file('bin');
    mkdirSync(bin);
    for (const tool of ['nm', 'objdump', 'readelf']) {
      symlinkSync(execFileSync('which', [tool]).toString().trim(), path.join(bin, tool));
    }
    const { client, call } = await connect({ PATH: bin });
    const args = { binary_path: file('old.ARM64'), function_name: 'main' };
    const { text } = await call('disassemble_function', args);
    expect(text).toContain('Install binutils-aarch64-linux-gnu');
    await client.close();
  });

  it('dumps the bytes that are in the file', async () => {
    const binary = file('old.x86-64');
    const { text } = await server.call('hexdump_section', { binary_path: binary, section: '.text', length: 40 });
    const rows = text.split('\n').filter(line => /^ [0-9a-f]+ /.test(line));
    const hex = rows.map(row => row.slice(1).split('  ')[0].split(' ').slice(1).join('')).join('');

    const headers = execFileSync('readelf', ['-S', '-W', binary]).toString();
    const offset = parseInt(headers.match(/ \.text +PROGBITS +[0-9a-f]+ ([0-9a-f]+)/)![1], 16);
    expect(hex).toBe(readFileSync(binary).toString('hex', offset, offset + 40));
  });

  it('falls back to the dynamic symbols of a stripped program, and says so', async () => {
    execFileSync('strip', ['-o', file('stripped'), file('old.x86-64')]);
    const { text } = await server.call('list_symbols', { binary_path: file('stripped'), symbol_type: 'undefined' });
    const imports = execFileSync('nm', ['-D', '--undefined-only', file('stripped')]).toString().trim().split('\n');
    expect(text).toContain('is stripped');
    expect(text).toContain(`Total: ${imports.length} symbols`);
  });

  it.each([
    ['analyze_binary', { detailed: true }, '**Functions**: '],
    ['list_functions', { filter: '^can_' }, '**Total functions**: 1'],
    ['get_sections', {}, '| .text '],
    ['get_size_breakdown', { top_n: 5 }, 'Largest Symbols (top 5)'],
  ])('answers %s', async (tool, args, expected) => {
    const { text, isError } = await server.call(tool, { binary_path: file('old.x86-64'), ...args });
    expect(isError).toBe(false);
    expect(text).toContain(expected);
  });

  it.each([
    ['diff_symbols', '| with_tax '],
    ['diff_sections', '| .text '],
  ])('answers %s', async (tool, expected) => {
    const files = { binary_a: file('old.x86-64'), binary_b: file('taxed.x86-64') };
    expect((await server.call(tool, files)).text).toContain(expected);
  });

  it('takes a name that starts with @ as a file, and not as a list of options', async () => {
    copyFileSync(file('old.x86-64'), file('@prog'));
    writeFileSync(file('prog'), '--version');
    const { client, call } = await connect({}, dir);
    expect((await call('list_functions', { binary_path: '@prog' })).text).toContain('can_withdraw');
    await client.close();
  });

  it('stays in BINDIFF_FILES_DIR when it is set', async () => {
    const inside = file('inside');
    mkdirSync(inside);
    copyFileSync(file('old.x86-64'), path.join(inside, 'app'));
    symlinkSync('/bin/ls', path.join(inside, 'link'));
    const { client, call } = await connect({ BINDIFF_FILES_DIR: inside }, inside);
    expect((await call('get_sections', { binary_path: 'app' })).isError).toBe(false);
    for (const outside of ['/bin/ls', '../old.x86-64', 'link']) {
      expect((await call('get_sections', { binary_path: outside })).text).toContain('is outside');
    }
    await client.close();
  });

  // Dropping it reaches into the SDK, so an SDK update can quietly bring it back.
  it("doesn't tie any tool to an old JSON Schema draft", async () => {
    const { tools } = await server.client.listTools();
    expect(tools).toHaveLength(10);
    expect(JSON.stringify(tools)).not.toContain('$schema');
  });
});
