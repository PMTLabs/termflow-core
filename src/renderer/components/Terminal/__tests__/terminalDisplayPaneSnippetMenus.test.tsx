/**
 * @jest-environment jsdom
 *
 * Mounted host coverage for plan 041. The real TerminalDisplay is used; only the xterm/PTY and
 * unrelated published-surface boundaries are stubbed so the menu, store, dialogs, and terminal
 * identity all run through their production wiring.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Provider } from 'react-redux';
import { store } from '../../../store';
import { setSnippets } from '../../../store/slices/settingsSlice';
import type { Snippet } from '../../../store/slices/settingsSlice';
import { addTab, setActiveTab } from '../../../store/slices/tabsSlice';
import { addTabTree, resetPanes, setActiveTabId } from '../../../store/slices/panesSlice';
import { TerminalDisplay } from '../TerminalDisplay';
import { stopBroadcast } from '../../../store/slices/broadcastSlice';
import { splitPaneById } from '../../../services/paneActions';
import { setSurfaceChrome } from '../../../services/surfaceChrome';
import { writeClipboardText } from '../../../utils/clipboard';

jest.mock('@xterm/xterm', () => ({ Terminal: class FakeTerminal {} }));
jest.mock('@termflow/terminal-core', () => {
  class FakeTerminalEngine {
    static focusSpy = jest.fn();
    static suppressHealUntil = 0;
    terminal = {};
    mount = jest.fn(() => true);
    unmount = jest.fn();
    relocateTo = jest.fn(() => 'relocated');
    attach = jest.fn();
    isScrolledToBottom = jest.fn(() => true);
    onScrollPosition = jest.fn(() => ({ dispose: jest.fn() }));
    setEndedRegionColors = jest.fn();
    setActive = jest.fn();
    setFontSize = jest.fn();
    setFontWeight = jest.fn();
    focus = FakeTerminalEngine.focusSpy;
    getContextMenuActions = jest.fn(() => ({
      copy: jest.fn(), paste: jest.fn(), clear: jest.fn(), selectAll: jest.fn(),
      resetRendering: jest.fn(), toggleWebGL: jest.fn(),
    }));
    hasCopyableSelection = jest.fn(() => false);
    isWebGLGloballyDisabled = jest.fn(() => true);
    isSelectionMode = jest.fn(() => false);
    isMouseTrackingActive = jest.fn(() => false);
    getCopyableSelection = jest.fn(() => '');
    getLinkAt = jest.fn(() => null);
    getCursorPixelPosition = jest.fn(() => null);
  }
  return { TerminalEngine: FakeTerminalEngine, pasteToTerminal: jest.fn(() => true), isBroadcastAvailable: () => true };
});
jest.mock('../ContextMenu.css', () => ({}));
jest.mock('../TerminalDisplay.css', () => ({}));
jest.mock('../MainBridge', () => ({ createMainBridge: jest.fn(() => ({})) }));
jest.mock('../useTerminalSearch', () => ({
  useTerminalSearch: () => ({
    open: false, query: '', caseSensitive: false, wholeWord: false, regex: false,
    result: { resultIndex: -1, resultCount: 0 }, focusToken: 0,
    setQuery: jest.fn(), toggleCaseSensitive: jest.fn(), toggleWholeWord: jest.fn(),
    toggleRegex: jest.fn(), next: jest.fn(), previous: jest.fn(), close: jest.fn(),
    openSearch: jest.fn(),
  }),
}));
jest.mock('../useCommandSuggest', () => ({
  useCommandSuggest: () => ({
    open: false, items: [], selectedIndex: 0, focused: false, anchor: null,
    pick: jest.fn(), close: jest.fn(), onInputLineChanged: jest.fn(), onAction: jest.fn(),
  }),
}));
jest.mock('../useSurfaceRelocation', () => ({
  useSurfaceRelocation: () => ({ engineMounted: jest.fn(), engineGeneration: 0, host: null }),
}));
jest.mock('../useOverlayChromeGate', () => ({ useOverlayChromeGate: jest.fn() }));
jest.mock('../../../hooks/useDismissOnTabDeactivate', () => ({ useDismissOnTabDeactivate: jest.fn() }));
jest.mock('../TerminalSearchBar', () => ({ TerminalSearchBar: () => null }));
jest.mock('../CommandSuggestPopup', () => ({ CommandSuggestPopup: () => null }));
jest.mock('../ScrollToBottomButton', () => ({ ScrollToBottomButton: () => null }));
jest.mock('../../Automation/AutomationMenuSection', () => ({ automationMenuItems: () => [] }));
jest.mock('../../../services/paneActions', () => ({
  openNewTabWithDefaultProfile: jest.fn(), openNewWindow: jest.fn(), splitPaneById: jest.fn(),
}));
jest.mock('../../../services/TerminalService', () => ({
  terminalService: {
    takePromptGateHandoff: jest.fn(), takeWin32InputModeHandoff: jest.fn(),
    takeKeyboardProtocolHandoff: jest.fn(),
    stashPromptGate: jest.fn(), markReattachedSession: jest.fn(), stashKeyboardProtocol: jest.fn(),
    writeToTerminal: jest.fn(() => Promise.resolve()),
  },
}));
jest.mock('../../../services/commandHistoryService', () => ({
  commandHistoryService: { record: jest.fn(), ensureDirLoaded: jest.fn(() => Promise.resolve()), match: jest.fn(() => []) },
}));
jest.mock('../../../services/cwdSnapshot', () => ({ getCwdSnapshot: jest.fn(() => undefined) }));
jest.mock('../../../services/AgentSchemeTracker', () => ({
  agentSchemeTracker: {
    getAgentForTerminal: jest.fn(() => undefined), getDetectedAgentForTerminal: jest.fn(() => undefined), isSshForeground: jest.fn(() => false),
    subscribe: jest.fn(() => jest.fn()), refreshNow: jest.fn(() => Promise.resolve()),
  },
}));
jest.mock('../../../services/openSettings', () => ({ openSettingsTab: jest.fn() }));
jest.mock('../../../services/insertTextIntoTerminal', () => ({ insertTextIntoTerminal: jest.fn() }));
jest.mock('../../../services/surfaceChrome', () => ({
  ...(() => {
    const surfaces = new Map<string, unknown>();
    return {
      setSurfaceChrome: jest.fn((id: string, _owner: unknown, chrome: unknown) => {
        surfaces.set(id, chrome);
      }),
      clearSurfaceChrome: jest.fn((id: string) => { surfaces.delete(id); }),
      getSurfaceChrome: jest.fn((id: string) => surfaces.get(id)),
    };
  })(),
}));
jest.mock('../../../api/tauri-bridge', () => ({ getWindowsBuildNumber: jest.fn(() => 0) }));
jest.mock('@tauri-apps/api/event', () => ({ listen: jest.fn(() => Promise.resolve(jest.fn())) }));
jest.mock('../../../utils/clipboard', () => ({
  readClipboardText: jest.fn(() => Promise.resolve('')),
  writeClipboardText: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../../store/colorSchemas', () => ({
  DEFAULT_COLOR_SCHEMA_ID: 'default', COLOR_SCHEMAS: [], getSchemaTheme: jest.fn(() => ({ background: '#000000' })),
}));
jest.mock('../../../store/terminalTheme', () => ({
  resolveSchemaId: jest.fn(() => 'default'), setPaneBackgroundVar: jest.fn(),
}));
jest.mock('../../../utils/diag', () => ({ termDiag: jest.fn(), isTermDiagEnabled: jest.fn(() => false), setTermDiag: jest.fn() }));

const longText = `${'echo a very long command '.repeat(4)}\necho second line`;
const firstSnippet: Snippet = {
  id: 'mounted-first',
  label: 'First saved label',
  text: 'first snippet text',
  createdAt: 1000,
};
const secondSnippet: Snippet = {
  id: 'mounted-second',
  label: 'Saved label '.repeat(8),
  text: longText,
  createdAt: 2000,
};
const seedSnippets = [firstSnippet, secondSnippet];

let container: HTMLDivElement;
let root: Root;
let dispatchSpy: jest.SpyInstance;

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).electronAPI = {
    setConfigValue: jest.fn(),
    writeToTerminal: jest.fn(() => Promise.resolve()),
  };
});

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  store.dispatch(resetPanes());
  store.dispatch(addTab({ id: 'shortcut-tab', title: 'Shortcut tab', shellType: 'default' }));
  store.dispatch(addTabTree({ tabId: 'shortcut-tab', tree: { id: 'pane-b', type: 'terminal', terminalId: 'term-b' } }));
  store.dispatch(setActiveTabId('shortcut-tab'));
  store.dispatch(setActiveTab('shortcut-tab'));
  store.dispatch(setSnippets(seedSnippets));
  dispatchSpy = jest.spyOn(store, 'dispatch');
  (splitPaneById as jest.Mock).mockClear();
  (writeClipboardText as jest.Mock).mockClear();
  (setSurfaceChrome as jest.Mock).mockClear();
  await renderDisplays();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  store.dispatch(resetPanes());
  store.dispatch(setSnippets([]));
  dispatchSpy.mockRestore();
  jest.clearAllMocks();
});

async function renderDisplays() {
  await act(async () => {
    root.render(
      <Provider store={store}>
        <TerminalDisplay terminalId="term-a" paneId="pane-a" onData={jest.fn()} onResize={jest.fn()} onTitleChange={jest.fn()} />
        <TerminalDisplay terminalId="term-b" paneId="pane-b" onData={jest.fn()} onResize={jest.fn()} onTitleChange={jest.fn()} />
      </Provider>,
    );
  });
}

const terminal = (id: string) => document.querySelector<HTMLElement>(`.terminal-display[data-terminal-id="${id}"]`)!;
const rootMenu = () => document.querySelector<HTMLElement>('.context-menu');
const flyoutRows = () => Array.from(document.querySelectorAll<HTMLButtonElement>(
  '.context-menu-flyout[data-flyout-depth="0"] .context-menu-flyout-row',
));
const action = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('.context-menu-flyout-row-action'))
  .find((button) => button.textContent === label)!;

async function rightClickTerminal(id: string) {
  await act(async () => {
    terminal(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  });
}

async function openSnippetsFromContext(id: string) {
  await rightClickTerminal(id);
  const item = Array.from(document.querySelectorAll<HTMLElement>('.context-menu-item'))
    .find((candidate) => candidate.textContent?.includes('Snippets'))!;
  await act(async () => item.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

async function openSnippetActions(id: string, snippetId = secondSnippet.id) {
  await openSnippetsFromContext(id);
  const row = flyoutRows().find((candidate) => candidate.dataset.rowId === `snippet-${snippetId}`)!;
  await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
}

function setField(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!;
  setter.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('focus on maximize/restore', () => {
  const focusSpy = () => jest.requireMock('@termflow/terminal-core').TerminalEngine.focusSpy as jest.Mock;
  const show = (maximized: boolean, shouldFocus: boolean) => act(async () => {
    root.render(
      <Provider store={store}>
        <TerminalDisplay terminalId="term-b" paneId="pane-b" maximized={maximized} shouldFocus={shouldFocus} />
      </Provider>,
    );
  });

  it('returns focus to the selected terminal on both edges', async () => {
    await show(false, true);
    for (const maximized of [true, false]) {
      focusSpy().mockClear();
      await show(maximized, true);
      expect(focusSpy()).toHaveBeenCalledTimes(1);
    }
  });

  it('never takes focus for a pane that is not selected', async () => {
    await show(false, false);
    focusSpy().mockClear();
    await show(true, false);
    await show(false, false);
    expect(focusSpy()).not.toHaveBeenCalled();
  });
});

describe('mounted TerminalDisplay plan 041 hosts', () => {
  it('body broadcast menu shares the tab label, live enablement and stop hint', async () => {
    await rightClickTerminal('term-b');
    const row = () => [...document.querySelectorAll<HTMLButtonElement>('.context-menu-item')]
      .find(button => /Focus all panes in this tab|Stop focusing all panes/.test(button.textContent ?? ''))!;
    expect(row().textContent).toContain('Focus all panes in this tab');
    expect(row().disabled).toBe(true);
    await act(async () => {
      store.dispatch(addTabTree({ tabId: 'shortcut-tab', tree: { id: 'split-b', type: 'split', direction: 'horizontal', children: [
        { id: 'pane-b', type: 'terminal', terminalId: 'term-b' },
        { id: 'pane-c', type: 'terminal', terminalId: 'term-c' },
      ] } }));
    });
    await rightClickTerminal('term-b');
    expect(row().disabled).toBe(false);
    await act(async () => row().click());
    expect(store.getState().broadcast).toEqual({ mode: 'tab', tabId: 'shortcut-tab' });
    await rightClickTerminal('term-b');
    expect(row().textContent).toContain('Stop focusing all panes');
    expect(row().textContent).toContain('Ctrl+Shift+B');
    await act(async () => store.dispatch(stopBroadcast()));
  });
  it('renders one New Pane row for terminal B and maps all six activation surfaces', async () => {
    const expected = [
      ['vertical', 'after'], ['vertical', 'after'], ['vertical', 'after'],
      ['horizontal', 'after'], ['vertical', 'before'], ['horizontal', 'before'],
    ] as const;
    const labels = ['New pane right', 'New pane bottom', 'New pane left', 'New pane up'];
    const surface = (row: HTMLElement, controls: HTMLButtonElement[], index: number) =>
      index === 0 ? row : index === 1 ? row.querySelector<HTMLButtonElement>('.new-pane-row-main')! : controls[index - 2];

    for (let index = 0; index < expected.length; index += 1) {
      await rightClickTerminal('term-b');
      const menu = rootMenu()!;
      const panes = menu.querySelectorAll('.new-pane-row');
      expect(panes).toHaveLength(1);
      expect(menu.textContent).toContain('New Pane');
      for (const oldLabel of ['New Pane Right', 'New Pane Left', 'New Pane Up', 'New Pane Down']) {
        expect(menu.textContent).not.toContain(oldLabel);
      }
      const row = panes[0] as HTMLElement;
      const controls = Array.from(row.querySelectorAll<HTMLButtonElement>('.new-pane-row-action'));
      expect(controls.map((button) => button.getAttribute('aria-label'))).toEqual(labels);
      await act(async () => {
        surface(row, controls, index).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(splitPaneById).toHaveBeenCalledTimes(1);
      expect(splitPaneById).toHaveBeenCalledWith('pane-b', ...expected[index]);
      expect(rootMenu()).toBeNull();
      (splitPaneById as jest.Mock).mockClear();
    }
  });

  it('routes every live snippet action through terminal B, including dialogs and standalone Insert', async () => {
    const insertTextIntoTerminal = jest.requireMock('../../../services/insertTextIntoTerminal').insertTextIntoTerminal as jest.Mock;

    await openSnippetActions('term-b');
    const row = flyoutRows().find((candidate) => candidate.dataset.rowId === `snippet-${secondSnippet.id}`)!;
    expect(row.querySelector('.context-menu-flyout-label')!.textContent!.length)
      .toBeLessThan(longText.split('\n', 1)[0].length);
    await act(async () => action('Insert').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(insertTextIntoTerminal).toHaveBeenCalledTimes(1);
    expect(insertTextIntoTerminal).toHaveBeenCalledWith('term-b', longText);
    expect(insertTextIntoTerminal.mock.calls.every(([terminalId]) => terminalId !== 'term-a')).toBe(true);
    expect(store.getState().settings.snippets.find((snippet) => snippet.id === secondSnippet.id)!.usageCount).toBe(1);
    const recordCall = dispatchSpy.mock.calls.findIndex(([value]) => value.type === 'settings/recordSnippetUse');
    expect(recordCall).toBeGreaterThanOrEqual(0);
    expect(dispatchSpy.mock.invocationCallOrder[recordCall]).toBeLessThan(insertTextIntoTerminal.mock.invocationCallOrder[0]);

    await openSnippetActions('term-b');
    await act(async () => action('Copy').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(writeClipboardText).toHaveBeenCalledTimes(1);
    expect(writeClipboardText).toHaveBeenCalledWith(longText);

    await act(async () => { store.dispatch(setSnippets(seedSnippets)); });
    await openSnippetActions('term-b');
    await act(async () => action('Edit').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const dialog = document.querySelector<HTMLElement>('.snippet-dialog')!;
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    const label = dialog.querySelector<HTMLInputElement>('[data-field="label"]')!;
    expect(textarea.value).toBe(longText);
    expect(label.value).toBe(secondSnippet.label);
    // Edit leaves the menu and its Snippets list up UNDER the dialog (the Add-New-Snippet
    // precedent); only the row's action panel has gone.
    expect(document.querySelector('.context-menu')).not.toBeNull();
    expect(flyoutRows().filter((r) => r.dataset.rowId?.startsWith('snippet-')).length).toBe(seedSnippets.length);
    expect(document.querySelector('.context-menu-flyout-row-actions')).toBeNull();
    await act(async () => setField(textarea, 'edited first line\nedited second line'));
    await act(async () => setField(label, 'edited label'));
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click());
    expect(dispatchSpy.mock.calls.some(([value]) => value.type === 'settings/updateSnippet'
      && value.payload?.id === secondSnippet.id
      && value.payload?.patch?.text === 'edited first line\nedited second line')).toBe(true);
    expect(store.getState().settings.snippets.find((snippet) => snippet.id === secondSnippet.id))
      .toMatchObject({ id: secondSnippet.id, text: 'edited first line\nedited second line' });
    expect(store.getState().settings.snippets.find((snippet) => snippet.id === firstSnippet.id)).toEqual(firstSnippet);
    // After Save the SAME still-open list shows the edit and inserts the new text at once.
    expect(document.querySelector('.snippet-dialog')).toBeNull();
    expect(document.querySelector('.context-menu')).not.toBeNull();
    const editedRow = flyoutRows().find((candidate) => candidate.dataset.rowId === `snippet-${secondSnippet.id}`)!;
    expect(editedRow.querySelector('.context-menu-flyout-label')!.textContent).toBe('edited label');
    insertTextIntoTerminal.mockClear();
    await act(async () => editedRow.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(insertTextIntoTerminal).toHaveBeenCalledTimes(1);
    expect(insertTextIntoTerminal).toHaveBeenCalledWith('term-b', 'edited first line\nedited second line');
    expect(document.querySelector('.context-menu')).toBeNull();

    await act(async () => { store.dispatch(setSnippets(seedSnippets)); });
    await openSnippetActions('term-b');
    await act(async () => action('Edit').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const cancelBefore = dispatchSpy.mock.calls.length;
    await act(async () => document.querySelector<HTMLButtonElement>('.snippet-dialog [data-dialog-cancel]')!.click());
    expect(dispatchSpy.mock.calls).toHaveLength(cancelBefore);
    expect(store.getState().settings.snippets).toEqual(seedSnippets);
    // Cancel also lands back on the still-open list.
    expect(document.querySelector('.context-menu')).not.toBeNull();
    expect(flyoutRows().filter((r) => r.dataset.rowId?.startsWith('snippet-')).length).toBe(seedSnippets.length);
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    await act(async () => { store.dispatch(setSnippets(seedSnippets)); });
    await openSnippetActions('term-b');
    await act(async () => action('Delete').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.querySelector('.confirm-dialog')).not.toBeNull();
    expect(document.querySelector('.context-menu')).not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('.confirm-dialog [data-dialog-cancel]')!.click());
    expect(store.getState().settings.snippets).toEqual(seedSnippets);
    expect(document.querySelector('.confirm-dialog')).toBeNull();
    expect(document.querySelector('.context-menu')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'a', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }));
    });
    const standaloneRow = flyoutRows().find((candidate) => candidate.dataset.rowId === `snippet-${secondSnippet.id}`)!;
    await act(async () => standaloneRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await act(async () => action('Insert').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(insertTextIntoTerminal).toHaveBeenCalledTimes(2);
    expect(insertTextIntoTerminal).toHaveBeenLastCalledWith('term-b', longText);
    expect(insertTextIntoTerminal.mock.calls.every(([terminalId]) => terminalId !== 'term-a')).toBe(true);

    await openSnippetActions('term-b');
    await act(async () => action('Delete').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.querySelector('.confirm-dialog')).not.toBeNull();
    expect(document.querySelector('.context-menu')).not.toBeNull();
    const confirmBefore = dispatchSpy.mock.calls.length;
    await act(async () => document.querySelector<HTMLButtonElement>('.confirm-dialog [data-dialog-confirm]')!.click());
    expect(dispatchSpy.mock.calls.length).toBeGreaterThan(confirmBefore);
    expect(dispatchSpy.mock.calls.some(([value]) => value.type === 'settings/removeSnippet' && value.payload === secondSnippet.id)).toBe(true);
    expect(store.getState().settings.snippets.map((snippet) => snippet.id)).toEqual([firstSnippet.id]);
    expect(store.getState().settings.snippets[0]).toEqual(firstSnippet);
    expect(document.querySelector('.confirm-dialog')).toBeNull();
    expect(document.querySelector('.context-menu')).not.toBeNull();
  });
});
