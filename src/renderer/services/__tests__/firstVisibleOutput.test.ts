import { Terminal } from '@xterm/xterm';
import { watchFirstVisibleOutput } from '../firstVisibleOutput';

function fakeTerminal() {
  let lines = ['', ''];
  const listeners = new Set<() => void>();
  const term = {
    buffer: {
      active: {
        get length() { return lines.length; },
        getLine: (i: number) => ({ translateToString: () => lines[i] }),
      },
    },
    onWriteParsed: (cb: () => void) => {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    },
  } as unknown as Terminal;
  const write = (next: string[]) => { lines = next; [...listeners].forEach((cb) => cb()); };
  return { term, write, listeners };
}

describe('watchFirstVisibleOutput', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('ignores writes that draw nothing, then fires once on the first text', () => {
    const { term, write, listeners } = fakeTerminal();
    const seen = jest.fn();
    watchFirstVisibleOutput(term, seen);
    write(['', '   ']);
    expect(seen).not.toHaveBeenCalled();
    write(['PS C:\\>', '']);
    write(['PS C:\\> ls', '']);
    jest.runAllTimers();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('fires at once when the terminal already shows text', () => {
    const { term, write } = fakeTerminal();
    write(['restored', '']);
    const seen = jest.fn();
    watchFirstVisibleOutput(term, seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('gives up after the timeout for a silent program', () => {
    const { term, listeners } = fakeTerminal();
    const seen = jest.fn();
    watchFirstVisibleOutput(term, seen, 500);
    jest.advanceTimersByTime(499);
    expect(seen).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('never fires once cancelled', () => {
    const { term, write } = fakeTerminal();
    const seen = jest.fn();
    watchFirstVisibleOutput(term, seen)();
    write(['text', '']);
    jest.runAllTimers();
    expect(seen).not.toHaveBeenCalled();
  });
});
