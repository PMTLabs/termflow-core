/**
 * @jest-environment jsdom
 *
 * Maximizing a pane hides its siblings in a box the size of the whole split. Their engines
 * must be parked meanwhile and re-activated on restore, since activation is what re-fits them.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Provider, useSelector } from 'react-redux';

jest.mock('../TerminalPane.css', () => ({}));
jest.mock('../SplitPane.css', () => ({}));
jest.mock('../../Terminal/TerminalDisplay', () => ({
  TerminalDisplay: (p: { terminalId: string; isActive: boolean; shouldFocus: boolean; maximized: boolean }) => (
    <div
      data-term={p.terminalId}
      data-active={String(p.isActive)}
      data-focus={String(p.shouldFocus)}
      data-max={String(p.maximized)}
    />
  ),
  cleanupTerminalCache: () => {},
}));
// Header drag needs a PaneDragProvider ancestor; nothing here exercises dragging.
jest.mock('../dnd/usePaneDrag', () => ({ usePaneDrag: () => () => {} }));

jest.mock('../../../services/TerminalService', () => ({
  terminalService: {
    getProcessId: () => 'pc-1',
    getProcessIdForTerminal: () => 'pc-1',
    createTerminal: jest.fn(),
    writeToTerminal: jest.fn().mockResolvedValue(undefined),
    resizeTerminal: jest.fn().mockResolvedValue(undefined),
    closeTerminal: jest.fn().mockResolvedValue(undefined),
    stashPromptGate: jest.fn(),
  },
}));

// The tracker polls the backend for the pane's coding agent; irrelevant here, and its refresh
// would leave a floating promise rejecting after the test ends.
jest.mock('../../../services/AgentSchemeTracker', () => ({
  agentSchemeTracker: {
    getAgentForTerminal: () => null,
    getDetectedAgentForTerminal: () => null,
    getDetectedAgentExeForTerminal: () => null,
    refreshNow: () => Promise.resolve(),
    subscribe: () => () => {},
    start: () => {},
    stop: () => {},
  },
}));

import { PaneManager } from '../PaneManager';
import { store, RootState } from '../../../store';
import { addTabTree, focusPane, resetPanes, setActiveTabId, setMaximizedPane } from '../../../store/slices/panesSlice';

const TAB = 'tb-max';
const leaf = (n: string) => ({ id: `pn-${n}`, type: 'terminal' as const, terminalId: `tm-${n}` });

const Host: React.FC<{ isTabActive?: boolean }> = ({ isTabActive = true }) => {
  const panes = useSelector((st: RootState) => st.panes);
  return (
    <PaneManager
      tabId={TAB}
      paneTree={panes.treesByTabId[TAB]}
      activePaneId={panes.activePaneId}
      maximizedPaneId={panes.maximizedPaneByTabId[TAB] ?? null}
      isTabActive={isTabActive}
    />
  );
};

let container: HTMLDivElement;
let root: Root;
const render = (isTabActive = true) =>
  act(async () => root.render(<Provider store={store}><Host isTabActive={isTabActive} /></Provider>));
const read = (key: 'active' | 'focus' | 'max') =>
  Object.fromEntries(['a', 'b', 'c'].map(n => [n, container.querySelector<HTMLElement>(`[data-term="tm-${n}"]`)!.dataset[key]]));
const clickMaximize = (n: string) => act(async () => {
  container.querySelector<HTMLElement>(`[data-pane-id="pn-${n}"] [aria-label$=" pane"][title*="Ctrl+Shift+Enter"]`)!.click();
});

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  store.dispatch(resetPanes());
  store.dispatch(addTabTree({ tabId: TAB, tree: {
    id: 'pn-root', type: 'split', direction: 'vertical', children: [leaf('a'), {
      id: 'pn-inner', type: 'split', direction: 'horizontal', children: [leaf('b'), leaf('c')],
    }],
  } }));
  store.dispatch(setActiveTabId(TAB));
  store.dispatch(focusPane('pn-a'));
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  store.dispatch(resetPanes());
});

it('parks every hidden sibling and re-activates all of them on restore', async () => {
  await clickMaximize('b');
  expect(read('active')).toEqual({ a: 'false', b: 'true', c: 'false' });
  await render(false);
  await render(true);
  expect(read('active')).toEqual({ a: 'false', b: 'true', c: 'false' });
  await clickMaximize('b');
  expect(read('active')).toEqual({ a: 'true', b: 'true', c: 'true' });
});

it('leaves every pane active when the maximized id is not in the tree', async () => {
  await act(async () => { store.dispatch(setMaximizedPane({ tabId: TAB, paneId: 'pn-gone' })); });
  expect(read('active')).toEqual({ a: 'true', b: 'true', c: 'true' });
});

it('maximizing an unselected pane from its header menu selects it', async () => {
  await act(async () => {
    container.querySelector('[data-pane-id="pn-c"] .terminal-pane-header')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>('.pane-context-menu .context-menu-item')]
      .find(item => item.textContent?.includes('Maximize Pane'))!.click();
  });
  expect(read('max')).toEqual({ a: 'false', b: 'false', c: 'true' });
  expect(read('focus')).toEqual({ a: 'false', b: 'false', c: 'true' });
});
