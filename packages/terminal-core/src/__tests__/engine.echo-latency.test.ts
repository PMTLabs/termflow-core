/**
 * Live output is coalesced before it reaches xterm: 24 ms of quiet, 64 ms at most. Output that
 * follows the user's own input is its echo and waits only 4 ms, because that wait is felt as
 * typing lag. Everything else keeps the long wait, which stops a TUI's split redraw from
 * painting an intermediate cursor position.
 */
import { TerminalEngine } from '../TerminalEngine';
import { terminalCache } from '../cache';
import type { TerminalBridge } from '../types';
import type { Terminal as MockTerminal } from '../__mocks__/xterm';

type Mock = MockTerminal & { keyHandler: (event: KeyboardEvent) => boolean };

let engines: TerminalEngine[] = [];

function attached(cacheKey: string) {
  const subscribers: Array<(data: string) => void> = [];
  const bridge: TerminalBridge = {
    onData(_processId, cb) {
      subscribers.push(cb);
      return { dispose() {} };
    },
    onExit: () => ({ dispose() {} }),
    write() {},
    resize() {},
  };
  const engine = new TerminalEngine(bridge, { cacheKey });
  engines.push(engine);
  const element = document.createElement('div');
  Object.defineProperty(element, 'offsetWidth', { value: 800, configurable: true });
  Object.defineProperty(element, 'offsetHeight', { value: 600, configurable: true });
  document.body.appendChild(element);
  engine.mount(element);
  engine.attach('p1');
  const term = terminalCache.get(cacheKey)!.terminal as unknown as Mock;
  return { term, output: (data: string) => subscribers.forEach((cb) => cb(data)) };
}

/** Mount, let hydration finish, then take control of the clock. */
async function live(cacheKey: string) {
  jest.useRealTimers();
  const rig = attached(cacheKey);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(terminalCache.get(cacheKey)!.hydrating).toBe(false);
  jest.useFakeTimers();
  rig.term.written.length = 0;
  return rig;
}

const key = (name: string) => ({
  type: 'keydown', key: name, code: '', ctrlKey: false, altKey: false, shiftKey: false,
  metaKey: false, repeat: false, isComposing: false, preventDefault() {}, stopPropagation() {},
} as unknown as KeyboardEvent);

beforeEach(() => {
  terminalCache.clear();
  (global as any).ResizeObserver ??= class {
    observe() {}
    disconnect() {}
    unobserve() {}
  };
});

afterEach(() => {
  jest.useRealTimers();
  engines.forEach((engine) => engine.unmount());
  engines = [];
  terminalCache.clear();
});

test('output with no recent input waits for 24 ms of quiet', async () => {
  const { term, output } = await live('quiet');
  output('frame');
  jest.advanceTimersByTime(23);
  expect(term.written).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(term.written).toEqual(['frame']);
});

test.each([
  ['typed text', (term: Mock) => term._core.coreService.triggerDataEvent('a', true)],
  ['a key handled before xterm', (term: Mock) => { term.keyHandler(key('a')); }],
])('the echo of %s is written after 4 ms', async (_label, input) => {
  const { term, output } = await live('echo');
  input(term);
  output('a');
  jest.advanceTimersByTime(3);
  expect(term.written).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(term.written).toEqual(['a']);
});

test('an echo split into chunks is still written once', async () => {
  const { term, output } = await live('split');
  term.keyHandler(key('a'));
  for (const chunk of ['\x1b[?2026h', 'a', '\x1b[?2026l']) {
    output(chunk);
    jest.advanceTimersByTime(2);
  }
  jest.advanceTimersByTime(2);
  expect(term.written).toEqual(['\x1b[?2026ha\x1b[?2026l']);
});

test.each([
  ["xterm's own reply to a query", (term: Mock) => term.emitReply('\x1b[1;1R')],
  ['a bare modifier key', (term: Mock) => { term.keyHandler(key('Shift')); }],
])('%s does not shorten the wait', async (_label, input) => {
  const { term, output } = await live('reply');
  input(term);
  output('frame');
  jest.advanceTimersByTime(23);
  expect(term.written).toEqual([]);
});

test('the short wait ends 300 ms after the input', async () => {
  const { term, output } = await live('expired');
  term.keyHandler(key('a'));
  jest.advanceTimersByTime(300);
  output('later');
  jest.advanceTimersByTime(23);
  expect(term.written).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(term.written).toEqual(['later']);
});

test('a continuous stream while typing still flushes within 64 ms', async () => {
  const { term, output } = await live('stream');
  term.keyHandler(key('a'));
  for (let at = 0; at < 66; at += 3) {
    output('.');
    jest.advanceTimersByTime(3);
  }
  expect(term.written.length).toBeGreaterThanOrEqual(1);
});
