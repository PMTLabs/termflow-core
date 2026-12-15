import { store } from '../store';
import { applyView } from '../store/slices/sshSlice';
import { setDefaultProfile, setShellProfiles } from '../store/slices/settingsSlice';
import type { SshConnection, SshConnectionInput, SshFolder, SshReply } from '../types/ssh';

export const profile = { id: 'shell', name: 'Local Shell', path: '/bin/bash', args: [], env: {}, icon: 'bash' };
export const otherProfile = { ...profile, id: 'other', name: 'Other Shell' };
export const saved = (id: string, patch: Partial<SshConnection> = {}): SshConnection => ({
  id, name: id, host: `${id}.example`, port: 22, user: 'tester', auth: 'agent', identityFile: null,
  jumpConnectionId: null, extraOptions: [], folderId: null, order: 0, bookmarked: false,
  hasSavedSecret: false, lastUsedAt: null, ...patch,
});
export const sshReply = (connections: SshConnection[], folders: SshFolder[] = [], revision = store.getState().ssh.revision + 1): SshReply =>
  ({ revision, view: { revision, connections, folders, loadError: null } });
export const replaceSaved = (...args: Parameters<typeof sshReply>) => store.dispatch(applyView(sshReply(...args)));

export function preparePicker() {
  const api = {
    sshSessionOpen: jest.fn(),
    sshSessionState: jest.fn(),
    setDefaultProfile: jest.fn(),
    pickFile: jest.fn<Promise<string | null>, [string?]>(),
    ssh: {
      launchTerminal: jest.fn(), markUsed: jest.fn(() => new Promise(() => {})),
      get: jest.fn<Promise<SshReply>, []>(),
      upsertConnection: jest.fn(async (input: SshConnectionInput) => sshReply([
        ...store.getState().ssh.view.connections, saved('quick-saved', input),
      ])),
    },
  };
  Object.defineProperty(window, 'electronAPI', { configurable: true, writable: true, value: api });
  store.dispatch(setShellProfiles([otherProfile, profile]));
  store.dispatch(setDefaultProfile(profile.id));
  replaceSaved([]);
  return api;
}

export function quickField(name: string) {
  return document.querySelector<HTMLInputElement>(`.ssh-quick input[name="${name}"]`)!;
}

export const quickSubmit = () => document.querySelector<HTMLButtonElement>('.ssh-quick button[type="submit"]')!;

export function fillQuickField(name: string, value: string) {
  const input = quickField(name);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function key(target: EventTarget, name: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

export function button(text: string, root: ParentNode = document) {
  const el = Array.from(root.querySelectorAll('button')).find(el => el.textContent?.includes(text));
  if (!el) throw new Error(`Missing button: ${text}`);
  return el;
}
