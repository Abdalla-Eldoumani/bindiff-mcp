import { execFile } from 'child_process';
import { stat } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT = 30000; // 30 seconds
const MAX_OUTPUT = 50 * 1024 * 1024; // 50MB buffer for large binaries

const TOOLS = ['nm', 'objdump', 'readelf'];

/**
 * Wrapper class for GNU binutils commands
 */
export class Binutils {
  /**
   * @param prefix Put in front of every command, for a cross toolchain
   */
  constructor(private prefix = '') {}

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
      const err = error as NodeJS.ErrnoException & { stderr?: string };
      if (err.code === 'ENOENT') {
        throw new Error(`Command not found: ${command}. Ensure GNU binutils is installed and in PATH.`);
      }
      if (err.code === 'ETIMEDOUT') {
        throw new Error(`Command timed out: ${command} ${args.join(' ')}`);
      }
      if (err.stderr) {
        throw new Error(`${command} error: ${err.stderr}`);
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
    return file;
  }

  /**
   * Run nm on a file
   */
  async nm(binary: string, args: string[]): Promise<string> {
    return this.exec(`${this.prefix}nm`, [...args, await this.resolveFile(binary)]);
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
