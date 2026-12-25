import { describe, it, expect } from 'vitest';
import { AddressBook, diffCode, parseCode, showInstruction } from '../src/lib/code.js';
import { Section, Symbol } from '../src/lib/types.js';

const symbol = (name: string, address: string, size: number, type: string): Symbol => ({
  name,
  address,
  size,
  type,
  binding: 'global',
});
const section = (name: string, address: string, offset: string, size: number, flags: string): Section => ({
  index: 1,
  name,
  type: 'PROGBITS',
  address,
  offset,
  size,
  flags,
});

describe('parseCode', () => {
  it('remembers an ARM64 page across a return, for the code that jumped over it', () => {
    const book = new AddressBook([symbol('history', '28d0', 64, 'b')], [], Buffer.alloc(0));
    const code = parseCode(
      `0000000000001000 <load>:
    1000:	adrp	x22, 2000 <pages>
    1004:	cbz	x0, 1010 <load+0x10>
    1008:	ldp	x21, x22, [sp], #16
    100c:	ret
    1010:	add	x2, x22, #0x8d0`,
      book,
      true
    );
    expect(showInstruction(code.get('load')!.at(-1)!)).toBe('add x2, x22, <history>');
  });

  it('takes a number for an address only when something is there', () => {
    const file = Buffer.from('\0\0\0\0hello\0');
    const book = new AddressBook(
      [symbol('main', '401000', 64, 'T')],
      [section('.text', '401000', '0', 4, 'AX'), section('.rodata', '402000', '4', 6, 'A')],
      file
    );
    const code = parseCode(
      `0000000000401000 <main>:
  401000:	mov    edi,0x402000
  401005:	test   eax,0x401020
  40100a:	mov    eax,0x500000`,
      book,
      true
    );
    expect(code.get('main')!.map(showInstruction)).toEqual([
      'mov edi,"hello"',
      'test eax,0x401020',
      'mov eax,0x500000',
    ]);
  });

  it('keeps two static functions with the same name apart', () => {
    const code = parseCode(
      `0000000000001000 <helper>:
    1000:	ret
    1001:	nop

0000000000001010 <helper>:
    1010:	leave
    1011:	ret`,
      new AddressBook([], [], Buffer.alloc(0)),
      false
    );
    expect([...code]).toEqual([['helper', ['ret']], ['helper (2)', ['leave', 'ret']]]);
  });
});

describe('diffCode', () => {
  // The end of one section and the first variable of the next are the same address, until something moves.
  it('takes two addresses as the same when they share a name', () => {
    const clear = (address: string) => `0000000000001000 <clear>:\n    1000:\tlea    rdi,[rip+0x1]        # ${address} <x>`;
    const before = new AddressBook([symbol('bss_start', '2000', 0, 'B'), symbol('first', '2000', 4, 'b')], [], Buffer.alloc(0));
    const after = new AddressBook([symbol('bss_start', '2000', 0, 'B'), symbol('first', '2010', 4, 'b')], [], Buffer.alloc(0));

    const old = parseCode(clear('2000'), before, false);
    expect(diffCode(old, parseCode(clear('2000'), after, false))).toEqual([]);
    expect(diffCode(old, parseCode(clear('2010'), after, false))).toEqual([]);
    expect(diffCode(old, parseCode(clear('2011'), after, false))).toMatchObject([
      { name: 'clear', oldInstruction: 'lea rdi,[rip+<first>]', newInstruction: 'lea rdi,[rip+<first+0x1>]' },
    ]);
  });
});
