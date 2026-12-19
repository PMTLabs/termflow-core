import { KittyApcFilter, parseKittyControl } from '../kittyGraphics/parser';

describe('parseKittyControl', () => {
  it('parses integer and string keys', () => {
    expect(parseKittyControl('a=T,f=100,t=d,i=42,p=7,z=-3,C=1,q=2')).toEqual({
      a: 'T',
      f: 100,
      t: 'd',
      i: 42,
      p: 7,
      z: -3,
      C: 1,
      q: 2,
    });
  });

  it('flags malformed integer or key syntax without throwing', () => {
    expect(parseKittyControl('i=abc,badtoken,f=32')).toEqual({
      malformed: true,
      f: 32,
    });
    // F9: negative values are rejected for unsigned keys; allowed only for z.
    const neg = parseKittyControl('i=-1,X=-5,z=-3');
    expect(neg.malformed).toBe(true);
    expect(neg.i).toBeUndefined();
    expect(neg.X).toBeUndefined();
    expect(neg.z).toBe(-3);
  });

  it('ignores unknown forward-compat keys', () => {
    const parsed = parseKittyControl('a=q,futureKey=999,i=1');
    expect(parsed.malformed).toBeUndefined();
    expect(parsed.a).toBe('q');
    expect(parsed.i).toBe(1);
  });
});

describe('KittyApcFilter', () => {
  it('fast-paths plain text untouched', () => {
    const filter = new KittyApcFilter();
    const text = 'hello world\r\n\x1b[32mgreen\x1b[0m';
    expect(filter.process(text)).toEqual([{ type: 'text', data: text }]);
    expect(filter.isMidSequence).toBe(false);
  });

  it('extracts interleaved text and Kitty APC sequences in order', () => {
    const filter = new KittyApcFilter();
    const segs = filter.process('before\x1b_Ga=q,i=42;YWJj\x1b\\after');
    expect(segs).toEqual([
      { type: 'text', data: 'before' },
      { type: 'apc', control: { a: 'q', i: 42 }, payload: 'YWJj' },
      { type: 'text', data: 'after' },
    ]);
  });

  it('handles chunk split right between trailing ESC and _G (F7)', () => {
    const filter = new KittyApcFilter();
    const s1 = filter.process('hello\x1b');
    const s2 = filter.process('_Ga=q,i=1;\x1b\\world');
    expect(s1).toEqual([{ type: 'text', data: 'hello' }]);
    expect(s2).toEqual([
      { type: 'apc', control: { a: 'q', i: 1 }, payload: '' },
      { type: 'text', data: 'world' },
    ]);
  });

  it('flushes held trailing ESC when next chunk does not start APC', () => {
    const filter = new KittyApcFilter();
    expect(filter.process('abc\x1b')).toEqual([{ type: 'text', data: 'abc' }]);
    const segs = filter.process('[31mred');
    expect(segs.map((s) => (s.type === 'text' ? s.data : '')).join('')).toBe('\x1b[31mred');
  });

  it('survives arbitrary every-byte splits of a Kitty sequence', () => {
    const raw = 'pre\x1b_Ga=T,f=100,i=9;QUJDRA==\x1b\\post';
    const filter = new KittyApcFilter();
    const collected = [];
    for (let i = 0; i < raw.length; i++) {
      collected.push(...filter.process(raw[i]));
    }
    const text = collected
      .filter((s): s is { type: 'text'; data: string } => s.type === 'text')
      .map((s) => s.data)
      .join('');
    const apcs = collected.filter((s) => s.type === 'apc');
    expect(text).toBe('prepost');
    expect(apcs).toEqual([
      { type: 'apc', control: { a: 'T', f: 100, i: 9 }, payload: 'QUJDRA==' },
    ]);
  });

  it('accepts UTF-8 U+009C ST', () => {
    const filter = new KittyApcFilter();
    const segs = filter.process('\x1b_Ga=q,i=7;\u009cok');
    expect(segs).toEqual([
      { type: 'apc', control: { a: 'q', i: 7 }, payload: '' },
      { type: 'text', data: 'ok' },
    ]);
  });

  it('aborts and resyncs truncated APC on CAN, SUB, and interrupting ESC sequences (F7)', () => {
    const filter = new KittyApcFilter();
    expect(filter.process('\x1b_Ga=T;TRUNCATED\x18afterCAN')).toEqual([
      { type: 'apc-abort' },
      { type: 'text', data: 'afterCAN' },
    ]);
    expect(filter.process('\x1b_Ga=T;TRUNCATED\x1aafterSUB')).toEqual([
      { type: 'apc-abort' },
      { type: 'text', data: 'afterSUB' },
    ]);
    const escInterrupt = filter.process('\x1b_Ga=T;TRUNCATED\x1b[0mnormal');
    expect(escInterrupt.map((s) => (s.type === 'text' ? s.data : '')).join('')).toBe(
      '\x1b[0mnormal',
    );
    const apcRestart = filter.process('\x1b_Ga=T;TRUNCATED\x1b_Ga=q,i=5;\x1b\\done');
    expect(apcRestart).toEqual([
      { type: 'apc-abort' },
      { type: 'apc', control: { a: 'q', i: 5 }, payload: '' },
      { type: 'text', data: 'done' },
    ]);
  });

  it('drops non-Kitty APC sequences cleanly', () => {
    const filter = new KittyApcFilter();
    expect(filter.process('a\x1b_other-apc\x1b\\b')).toEqual([
      { type: 'text', data: 'a' },
      { type: 'text', data: 'b' },
    ]);
  });

  it('flags overflow when raw bytes exceed maxRawBytes and resyncs at ST', () => {
    const filter = new KittyApcFilter(8);
    const segs = filter.process('\x1b_Ga=T,i=1;AAAAAAAAAAAAAAAAAAAA\x1b\\ok');
    expect(segs).toEqual([
      { type: 'apc', control: { a: 'T', i: 1, overflowed: true }, payload: '' },
      { type: 'text', data: 'ok' },
    ]);
  });
});
