import { describe, it, expect } from 'vitest';
import { reply } from '../src/tools/reply.js';
import { matchNames } from '../src/utils/match.js';

describe('matchNames', () => {
  it('keeps the names that match', () => {
    expect([...matchNames(['parse_config', 'main', 'reparse'], '^parse')]).toEqual(['parse_config']);
  });

  it('stops a pattern that would never finish', () => {
    expect(() => matchNames(['a'.repeat(60) + '!'], '^(a+)+$')).toThrow(/takes too long/);
  });

  it('says when the pattern itself is wrong', () => {
    expect(() => matchNames(['main'], '(')).toThrow(/Invalid regex/);
  });
});

describe('reply', () => {
  it('cuts a report that is too long and says so', async () => {
    const { content } = await reply('reading', async () => 'x'.repeat(300_000));
    const [{ text }] = content as [{ text: string }];
    expect(text.length).toBeLessThan(101_000);
    expect(text).toContain('The whole report is 300000 characters');
  });
});
