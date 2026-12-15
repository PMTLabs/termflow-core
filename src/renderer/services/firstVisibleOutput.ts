import type { IDisposable, Terminal } from '@xterm/xterm';

/** A program that never prints must not sit behind "Starting new shell…" forever. */
export const FIRST_OUTPUT_TIMEOUT_MS = 10_000;

/** True once any cell holds text. ConPTY opens every session with mode/clear sequences that
 *  draw nothing, so "received bytes" is not "the user can see something". */
function hasVisibleText(term: Terminal): boolean {
  const buffer = term.buffer.active;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer.getLine(i)?.translateToString(true).trim()) return true;
  }
  return false;
}

/** Calls `onVisible` once: now if the terminal already shows text, else on the first write that
 *  draws some, else after the timeout. The returned function cancels it. */
export function watchFirstVisibleOutput(
  term: Terminal,
  onVisible: () => void,
  timeoutMs: number = FIRST_OUTPUT_TIMEOUT_MS,
): () => void {
  let subscription: IDisposable | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    subscription?.dispose();
    subscription = undefined;
    clearTimeout(timer);
  };
  const finish = () => {
    stop();
    onVisible();
  };
  if (hasVisibleText(term)) {
    onVisible();
    return stop;
  }
  subscription = term.onWriteParsed(() => {
    if (hasVisibleText(term)) finish();
  });
  timer = setTimeout(finish, timeoutMs);
  return stop;
}
