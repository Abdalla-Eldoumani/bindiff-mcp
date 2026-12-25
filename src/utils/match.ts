import vm from 'vm';

/**
 * Keep the names that match a regular expression
 *
 * A pattern like (a+)+$ can run for years on the wrong name, and nothing inside this process can stop
 * it, so it runs in a context with a time limit.
 */
export function matchNames(names: string[], pattern: string): Set<string> {
  const context = { names, pattern, matches: [] as string[] };
  try {
    vm.runInNewContext(
      'const regex = new RegExp(pattern); matches = names.filter(name => regex.test(name));',
      context,
      { timeout: 1000 }
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(
      code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
        ? `This pattern takes too long to match: ${pattern}`
        : `Invalid regex pattern: ${pattern}`
    );
  }
  return new Set(context.matches);
}
