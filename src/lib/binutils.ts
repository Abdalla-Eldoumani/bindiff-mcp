import { execFile } from 'child_process';
import { readFile, realpath, stat } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { parseNmOutput, parseReadelfHeader } from './parser.js';
import { Symbol } from './types.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT = 30000; // 30 seconds
const MAX_OUTPUT = 50 * 1024 * 1024; // 50 MB

const TOOLS = ['nm', 'objdump', 'readelf'];

/**
 * Wrapper class for GNU binutils commands
 */
export class Binutils {
  /**
   * @param prefix Put in front of every command, for a cross toolchain
   * @param filesDir When set, the only folder files are opened from
   */
  constructor(
    private prefix = '',
    private filesDir = ''
  ) {}

  /**
   * Execute a binutils command
   */
  private async exec(command: string, args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync(command, args, {
        timeout: DEFAULT_TIMEOUT,
        maxBuffer: MAX_OUTPUT,
        // The parsers read the English output.
        env: { ...process.env, LC_ALL: 'C' },
        // Windows looks for a program in the working directory first, and that can be somebody else's repo.
        cwd: path.dirname(process.execPath),
      });
      return stdout;
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      if (err.code === 'ENOENT') {
        throw new Error(`Command not found: ${command}. Ensure GNU binutils is installed and in PATH.`);
      }
      if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new Error(`${command} printed more than 50 MB, which is the most this server reads.`);
      }
      if (err.killed) {
        throw new Error(`${command} was stopped after ${DEFAULT_TIMEOUT / 1000} seconds.`);
      }
      if (err.stderr) {
        throw new Error(`${command} error: ${err.stderr.slice(0, 2000).trim()}`);
      }
      throw error;
    }
  }

  /**
   * Turn a name the caller gave into the full path of a file it may open.
   *
   * The tools take an argument that starts with "-" as an option, and one that starts with "@" as a
   * file full of options, nm's --plugin among them. A full path never starts with either.
   */
  private async resolveFile(name: string): Promise<string> {
    const file = path.resolve(name);
    const info = await stat(file).catch(() => {
      throw new Error(`File not found or not accessible: ${name}`);
    });
    if (!info.isFile()) {
      throw new Error(`Not a regular file: ${name}`);
    }
    if (this.filesDir) {
      const inside = path.relative(await realpath(this.filesDir), await realpath(file));
      if (path.isAbsolute(inside) || inside.split(path.sep)[0] === '..') {
        throw new Error(`${name} is outside ${this.filesDir}, the only folder this server opens files from.`);
      }
    }
    return file;
  }

  /**
   * List the symbols of a file. Installed programs are usually stripped, and then only the ones the
   * loader needs are left, so the note says which kind these are.
   */
  async symbols(binary: string, demangle = true): Promise<{ symbols: Symbol[]; note: string }> {
    const args = ['--print-size', ...(demangle ? ['-C'] : []), await this.resolveFile(binary)];
    const symbols = parseNmOutput(await this.exec(`${this.prefix}nm`, args));
    if (symbols.length > 0) {
      return { symbols, note: '' };
    }
    const dynamic = parseNmOutput(await this.exec(`${this.prefix}nm`, ['-D', ...args]));
    const rest = dynamic.length > 0
      ? 'These are its dynamic symbols, which are what it imports and exports.'
      : 'It has no symbols left at all.';
    return { symbols: dynamic, note: `_${binary} is stripped. ${rest}_\n\n` };
  }

  /**
   * Disassemble the code of a file. The host's objdump often knows only its own processor, so ARM64
   * files fall back to the cross tool.
   */
  async disassemble(binary: string, args: string[] = []): Promise<string> {
    const options = ['-d', '-C', ...args, await this.resolveFile(binary)];
    try {
      return await this.exec(`${this.prefix}objdump`, options);
    } catch (error) {
      if (!String(error).includes("can't disassemble for architecture")) throw error;
    }

    const { machine } = parseReadelfHeader(await this.readelf(binary, ['-h']));
    if (machine !== 'AArch64') {
      throw new Error(
        `This is a ${machine} file, and ${this.prefix}objdump can't disassemble it. ` +
          `Set BINDIFF_TOOLCHAIN_PREFIX to a toolchain that can.`
      );
    }
    return this.exec('aarch64-linux-gnu-objdump', options).catch(error => {
      if (!String(error).includes('Command not found')) throw error;
      throw new Error('This is an ARM64 file. Install binutils-aarch64-linux-gnu to disassemble it.');
    });
  }

  /**
   * Read the bytes of a file
   */
  async read(binary: string): Promise<Buffer> {
    return readFile(await this.resolveFile(binary));
  }

  /**
   * Run objdump on a file
   */
  async objdump(binary: string, args: string[]): Promise<string> {
    return this.exec(`${this.prefix}objdump`, [...args, await this.resolveFile(binary)]);
  }

  /**
   * Run readelf on a file
   */
  async readelf(binary: string, args: string[]): Promise<string> {
    return this.exec(`${this.prefix}readelf`, [...args, await this.resolveFile(binary)]);
  }

  /**
   * Check if binutils commands are available
   * Returns list of available and missing tools
   */
  async checkAvailability(): Promise<{ available: string[]; missing: string[] }> {
    const available: string[] = [];
    const missing: string[] = [];

    for (const tool of TOOLS) {
      try {
        await this.exec(`${this.prefix}${tool}`, ['--version']);
        available.push(tool);
      } catch {
        missing.push(tool);
      }
    }

    return { available, missing };
  }
}
