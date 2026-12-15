/** @jest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider } from 'react-redux';

jest.mock('../../../api/tauri-bridge', () => ({ __esModule: true, default: {} }));
jest.mock('@termflow/terminal-core', () => ({ DEFAULT_THEME: {}, terminalCache: new Map() }));
jest.mock('../../../services/TerminalService', () => ({ terminalService: {} }));

import { store } from '../../../store';
import { applyView, loadFailed } from '../../../store/slices/sshSlice';
import { setShellProfiles } from '../../../store/slices/settingsSlice';
import { button, fillQuickField, key, preparePicker, profile, quickField, quickSubmit, replaceSaved, saved, sshReply } from '../../../__testFixtures__/sshPickerFixture';
import type { SshReply } from '../../../types/ssh';
import { NewTabDropdown } from '../../NewTabDropdown';
import { AllSshConnectionsDialog, SshConnectionsDialogHost } from '../AllSshConnectionsDialog';

let root: Root;
let container: HTMLDivElement;
let api: ReturnType<typeof preparePicker>;
const launch = jest.fn((_id: string): string | null => null);
const onClose = jest.fn();
const search = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const active = () => document.getElementById(search().getAttribute('aria-activedescendant') ?? '')?.textContent;
const invoker = () => container.querySelector<HTMLButtonElement>('[aria-label="New tab options"]')!;
const render = (ui: React.ReactNode) => act(() => root.render(<Provider store={store}>{ui}</Provider>));
const mountDialog = (quickConnect = false) => render(<AllSshConnectionsDialog request={{ invoker: null, launch, quickConnect }} onClose={onClose} />);

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  api = preparePicker();
  launch.mockClear();
  onClose.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

test('arrow_home_end_enter_launch_exact_active_id_once', () => {
  // AllSshConnectionsDialog: reverse the onResultsKey index direction or remove submitted.current.
  replaceSaved([saved('one'), saved('two'), saved('three')]);
  mountDialog();
  act(() => { key(search(), 'ArrowDown'); });
  expect(active()).toContain('two.example');
  expect(document.activeElement).toBe(search());
  act(() => { key(search(), 'ArrowUp'); });
  expect(active()).toContain('one.example');
  act(() => { key(search(), 'End'); });
  expect(active()).toContain('three.example');
  act(() => { key(search(), 'Home'); });
  expect(active()).toContain('one.example');
  act(() => { key(search(), 'End'); });
  act(() => { key(search(), 'Enter'); key(search(), 'Enter'); });
  expect(launch.mock.calls).toEqual([['three']]);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('empty_ime_repeat_and_deleted_selection_never_launch', () => {
  // AllSshConnectionsDialog: remove the current-store id check, no-active or IME/repeat guard.
  mountDialog();
  act(() => { key(search(), 'Enter'); });
  expect(search().hasAttribute('aria-activedescendant')).toBe(false);
  expect(launch).not.toHaveBeenCalled();
  act(() => { replaceSaved([saved('old')]); });
  act(() => {
    key(search(), 'Enter', { isComposing: true });
    key(search(), 'Enter', { repeat: true });
  });
  expect(launch).not.toHaveBeenCalled();
  act(() => {
    replaceSaved([saved('new')]);
    key(search(), 'Enter'); // Render still shows old; never substitute new during activation.
  });
  expect(launch).not.toHaveBeenCalled();
  expect(active()).toContain('new.example');
  act(() => { key(search(), 'Enter'); });
  expect(launch.mock.calls).toEqual([['new']]);
});

test('tablist_arrows_do_not_eat_search_caret', () => {
  // AllSshConnectionsDialog: scope onFilterKey to the tablist, not the dialog.
  replaceSaved([saved('one'), saved('two', { bookmarked: true })]);
  mountDialog();
  let found!: KeyboardEvent;
  act(() => { found = key(search(), 'ArrowLeft'); });
  expect(found.defaultPrevented).toBe(false);
  const all = button('All', document.querySelector('[role="tablist"]')!);
  expect(all.getAttribute('aria-selected')).toBe('true');
  act(() => { all.focus(); key(all, 'ArrowRight'); });
  const bookmarked = button('Bookmarked');
  expect(document.activeElement).toBe(bookmarked);
  expect(bookmarked.getAttribute('aria-selected')).toBe('true');
  expect(active()).toContain('two.example');
});

function openFromMenu(item = 'All SSH Connections…') {
  render(<SshConnectionsDialogHost><NewTabDropdown /></SshConnectionsDialogHost>);
  act(() => { invoker().click(); });
  const row = button(item);
  act(() => { row.focus(); row.click(); });
  expect(row.isConnected).toBe(false);
}

test('escape_restores_invoker_and_writes_nothing', () => {
  // AllSshConnectionsDialog: remove returnFocus: request.invoker.
  replaceSaved([saved('one')]);
  openFromMenu();
  expect(document.activeElement).toBe(search());
  act(() => { key(search(), 'Escape'); });
  expect(search()).toBeNull();
  expect(document.activeElement).toBe(invoker());
  expect(api.ssh.markUsed).not.toHaveBeenCalled();
  expect(api.ssh.launchTerminal).not.toHaveBeenCalled();
});

test('focus_is_trapped_and_popup_survives_origin_menu_close', () => {
  // SshConnectionsDialogHost: move the modal into the menu; or disable useDialogA11y trapping.
  replaceSaved([saved('one')]);
  openFromMenu();
  expect(container.querySelector('.dropdown-menu')).toBeNull();
  expect(document.activeElement).toBe(search());
  act(() => { key(search(), 'Tab', { shiftKey: true }); });
  expect(document.activeElement).toBe(button('Connect', document.querySelector('.ssh-picker')!));
  act(() => { key(document.activeElement!, 'Tab'); });
  expect(document.activeElement).toBe(search());
});

test('picker_explains_availability_and_never_launches_from_a_read_only_view', () => {
  // sshPickerUnavailable: ignore the missing profile, read-only store, or 067 bridge prerequisite.
  replaceSaved([saved('one', { bookmarked: true })]);
  store.dispatch(setShellProfiles([]));
  openFromMenu();
  const dialog = document.querySelector('.ssh-picker')!;
  expect(dialog.textContent).toContain('No default shell profile is available for SSH.');
  expect(button('Connect', dialog).disabled).toBe(true);
  act(() => { key(search(), 'Enter'); key(search(), 'Escape'); });

  api = preparePicker();
  openFromMenu();
  act(() => {
    const revision = store.getState().ssh.revision + 1;
    store.dispatch(applyView({ revision, view: {
      revision, folders: [], connections: [saved('one')],
      loadError: { code: 'StoreUnavailable', message: 'Store is read-only.' },
    } }));
  });
  expect(document.querySelector('.ssh-picker')?.textContent).toContain('Store is read-only.');
  act(() => { store.dispatch(loadFailed({ message: 'Cannot load saved connections.' })); });
  expect(document.querySelector('.ssh-picker')?.textContent).toContain('Cannot load saved connections.');
  act(() => {
    Object.assign(api, { sshSessionOpen: undefined });
    replaceSaved([saved('one')]);
  });
  expect(document.querySelector('.ssh-picker')?.textContent).toContain('requires desktop host verification support');
  expect(api.ssh.markUsed).not.toHaveBeenCalled();
});

test('lower_revision_event_cannot_resurrect_deleted_row', () => {
  // sshSlice: invert the revision guard before applying the view.
  replaceSaved([saved('old'), saved('kept')]);
  mountDialog();
  const revision = store.getState().ssh.revision;
  act(() => { replaceSaved([saved('kept')]); });
  act(() => { replaceSaved([saved('old'), saved('kept')], [], revision); });
  expect(Array.from(document.querySelectorAll('[role=option]')).map(el => el.textContent)).toEqual([
    'kepttester@kept.exampleTop level',
  ]);
  act(() => { key(search(), 'Enter'); });
  expect(launch.mock.calls).toEqual([['kept']]);
});

const submitQuick = () => act(async () => { quickSubmit().click(); });
const alert = () => document.querySelector('[role="alert"]')?.textContent;
const authSelect = () => document.querySelector<HTMLSelectElement>('.ssh-quick select')!;
const quickRow = saved('new-id', { host: 'example.com', name: 'example.com', auth: 'password', user: '' });
const fillHost = () => act(() => fillQuickField('host', 'example.com'));
const pendingSave = () => {
  let resolve!: (reply: SshReply) => void;
  api.ssh.upsertConnection.mockReturnValueOnce(new Promise<SshReply>(done => { resolve = done; }));
  return resolve;
};

test('quick connect saves from an empty store and applies the matching new row before launch', async () => {
  mountDialog(true);
  expect(authSelect().value).toBe('password');
  expect(quickField('port').value).toBe('22');
  expect(quickField('identityFile')).toBeNull();
  api.ssh.upsertConnection.mockImplementationOnce(async input => sshReply([
    saved('concurrent', { ...input, port: 2200 }),
    saved('new-id', { ...input, host: '::1' }), // The backend removes IPv6 brackets.
  ]));
  launch.mockImplementationOnce(id => {
    expect(store.getState().ssh.view.connections.some(row => row.id === id)).toBe(true);
    return null;
  });
  act(() => { fillQuickField('host', '[::1]'); fillQuickField('user', 'tester'); });
  await submitQuick();
  expect(api.ssh.upsertConnection.mock.calls).toEqual([[{
    name: 'tester@[::1]', host: '[::1]', port: 22, user: 'tester', auth: 'password', identityFile: null,
    folderId: null, bookmarked: false, jumpConnectionId: null, extraOptions: [],
  }]]);
  expect(launch.mock.calls).toEqual([['new-id']]);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('Enter in the quick form reuses an identical connection, not the selected saved row', async () => {
  replaceSaved([
    { ...quickRow, id: 'via-jump', name: 'via-jump', jumpConnectionId: 'jump' },
    { ...quickRow, id: 'with-options', extraOptions: [['Compression', 'yes']] },
    { ...quickRow, bookmarked: true }, saved('jump'),
  ]);
  mountDialog(true);
  act(() => fillQuickField('host', 'EXAMPLE.COM'));
  expect(active()).toContain('via-jump');
  await act(async () => { key(quickField('host'), 'Enter'); });
  expect(api.ssh.upsertConnection).not.toHaveBeenCalled();
  expect(launch.mock.calls).toEqual([['new-id']]);
});

test('quick connect associates shared field errors, focuses the first, and supports key-file browsing', async () => {
  mountDialog(true);
  act(() => {
    fillQuickField('port', '65536'); fillQuickField('user', 'u@h');
    authSelect().value = 'keyFile';
    authSelect().dispatchEvent(new Event('change', { bubbles: true }));
  });
  await submitQuick();
  const errors = {
    host: 'Enter a host.', port: 'Port must be a number from 1 to 65535.',
    user: "User can't contain spaces, control characters, or “@”.",
    identityFile: 'Choose an identity file for key-file authentication.',
  };
  for (const [name, message] of Object.entries(errors)) {
    const input = quickField(name);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(message);
  }
  expect(document.activeElement).toBe(quickField('host'));
  expect(api.ssh.upsertConnection).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  api.pickFile.mockResolvedValueOnce('/keys/identity');
  await act(async () => { button('Browse').click(); });
  expect(api.pickFile).toHaveBeenCalledWith('Select SSH identity file');
  expect(quickField('identityFile').value).toBe('/keys/identity');
  const host = 'x'.repeat(100);
  act(() => { fillQuickField('host', host); fillQuickField('port', '2222'); fillQuickField('user', ''); });
  await submitQuick();
  expect(api.ssh.upsertConnection).toHaveBeenCalledWith(expect.objectContaining({
    name: host.slice(0, 80), user: '', port: 2222, auth: 'keyFile', identityFile: '/keys/identity',
  }));
});

test.each(['write-failed', 'store-read-only'])('quick connect keeps the draft on %s', async code => {
  mountDialog(true);
  const reply = sshReply([]);
  const loadError = { code: 'StoreUnavailable', message: 'Reload the read-only store.' };
  api.ssh.get.mockResolvedValueOnce({ ...reply, view: { ...reply.view, loadError } });
  api.ssh.upsertConnection.mockRejectedValueOnce({ code, message: 'Cannot save connection.' });
  fillHost();
  await submitQuick();
  expect(alert()).toBe('Cannot save connection.');
  expect(quickField('host').value).toBe('example.com');
  expect(launch).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(api.ssh.get).toHaveBeenCalledTimes(code === 'store-read-only' ? 1 : 0);
  expect(quickField('host').disabled).toBe(code === 'store-read-only');
});

test('quick connect retry after refusal does not save the connection twice', async () => {
  mountDialog(true);
  launch.mockReturnValueOnce('Launch refused.');
  fillHost();
  await submitQuick();
  expect(alert()).toBe('Launch refused.');
  expect(onClose).not.toHaveBeenCalled();
  await submitQuick();
  expect(api.ssh.upsertConnection).toHaveBeenCalledTimes(1);
  expect(launch.mock.calls).toEqual([['quick-saved'], ['quick-saved']]);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('quick connect blocks repeat, IME, duplicate submits and the saved-list launch while pending', async () => {
  const resolve = pendingSave();
  replaceSaved([saved('other')]);
  mountDialog(true);
  fillHost();
  const host = quickField('host');
  act(() => {
    key(host, 'Enter', { repeat: true });
    key(host, 'Enter', { isComposing: true });
    host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    key(host, 'Enter');
  });
  expect(api.ssh.upsertConnection).not.toHaveBeenCalled();
  act(() => {
    host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    key(host, 'Enter');
    quickSubmit().click();
    key(search(), 'Enter');
  });
  expect(api.ssh.upsertConnection).toHaveBeenCalledTimes(1);
  expect(launch).not.toHaveBeenCalled();
  await act(async () => resolve(sshReply([quickRow])));
  expect(launch.mock.calls).toEqual([['new-id']]);
});

test('closing while the save is pending applies the reply but never launches', async () => {
  const resolve = pendingSave();
  openFromMenu('Quick connect…');
  fillHost();
  await submitQuick();
  act(() => key(search(), 'Escape'));
  expect(search()).toBeNull();
  await act(async () => resolve(sshReply([quickRow])));
  expect(store.getState().ssh.view.connections).toEqual([quickRow]);
  expect(api.ssh.upsertConnection).toHaveBeenCalledTimes(1);
  expect(api.ssh.markUsed).not.toHaveBeenCalled();
});

test('quick connect rechecks live availability before saving and launching', async () => {
  const resolve = pendingSave();
  mountDialog(true);
  fillHost();
  act(() => { store.dispatch(setShellProfiles([])); quickSubmit().click(); });
  expect(api.ssh.upsertConnection).not.toHaveBeenCalled();
  expect(quickField('host').disabled).toBe(true);
  act(() => { store.dispatch(setShellProfiles([profile])); });
  await submitQuick();
  await act(async () => { store.dispatch(setShellProfiles([])); resolve(sshReply([quickRow])); });
  expect(api.ssh.upsertConnection).toHaveBeenCalledTimes(1);
  expect(launch).not.toHaveBeenCalled();
  expect(alert()).toContain('No default shell profile');
});

test('Manage connections closes the picker and opens the SSH settings category', async () => {
  const openSettingsInMainWindow = jest.fn(async () => {});
  Object.assign(api, { openSettingsInMainWindow });
  openFromMenu();
  await act(async () => { button('Manage connections…').click(); });
  expect(search()).toBeNull();
  expect(openSettingsInMainWindow.mock.calls).toEqual([['ssh', undefined]]);
  expect(api.ssh.upsertConnection).not.toHaveBeenCalled();
});

test('quick connect is collapsed by default; expanding focuses Host and collapsing keeps the draft', () => {
  mountDialog();
  const toggle = button('Quick connect');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(quickField('host')).toBeNull();
  expect(document.activeElement).toBe(search());
  act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(quickField('host'));
  expect(quickSubmit().classList.contains('primary')).toBe(true);
  expect(button('Connect', document.querySelector('.dialog-footer')!).classList.contains('primary')).toBe(false);
  fillHost();
  act(() => toggle.click());
  expect(quickField('host')).toBeNull();
  act(() => toggle.click());
  expect(quickField('host').value).toBe('example.com');
});

test('the Quick connect menu item opens the dialog expanded with Host focused, and returns focus', () => {
  replaceSaved([saved('one')]);
  openFromMenu('Quick connect…');
  expect(document.activeElement).toBe(quickField('host'));
  expect(active()).toContain('one.example');
  act(() => { key(quickField('host'), 'Escape'); });
  expect(search()).toBeNull();
  expect(document.activeElement).toBe(invoker());
});
