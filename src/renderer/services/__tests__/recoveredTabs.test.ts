import { archiveSession, recoveryCollector, regroupRecoveredTabs, rebuildTabs, terminalsIn } from '../recoveredTabs';
import { sweepOrphanSessions } from '../sessionOrphans';
import { runRecoveredSessions } from '../apiCreatedTab';

class Storage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

const term = (terminalId: string, name: string, extra = {}): any => ({ id: `pn-${terminalId}`, type: 'terminal', terminalId, name, ...extra });
const split = (direction: string, size: number, ...children: any[]): any => ({ id: 'pn-s', type: 'split', direction, size, children });

/** What a window that no longer exists left behind: one lone tab, one of three panes. */
const closedWindow = (timestamp = 1000): any => ({
  timestamp,
  tabs: [
    { id: 'tb-cpe', title: 'CPE', titleIsCustom: true, titleColor: '#f00', shellType: 'powershell', notifyMuted: true },
    { id: 'tb-solo', title: 'pwsh', shellType: 'powershell' },
  ],
  tabPanes: {
    'tb-cpe': split('vertical', 34, term('tm-a', 'cpe-leader', { nameIsCustom: true }),
      split('horizontal', 49, term('tm-b', 'cpe-orch1', { titleColor: '#0f0' }), term('tm-c', 'cpe-qa1'))),
    'tb-solo': term('tm-d', 'PowerShell 7'),
  },
});

const survivor = (origin: string) => ({ terminalId: `new-${origin}`, sessionKey: `${origin}~44cf` });
/** Shape, order, ratios and names: what the user sees. */
const layout = (n: any): any => n.type === 'terminal' ? [n.name, n.terminalId] : { [n.direction]: n.size, panes: n.children.map(layout) };

let storage: Storage;
let n: number;
const ids = (open: string[] = []) => ({ tabExists: (id: string) => open.includes(id), generateId: (p: string) => `${p}-gen${n++}` });
const save = (key: string, session: unknown) => storage.setItem(key, JSON.stringify(session));
beforeEach(() => { storage = new Storage(); n = 0; });

describe('rebuildTabs', () => {
  it('puts every pane back in its split, whatever order the shells are found in', () => {
    save('auto-terminal-state#gone', closedWindow());
    const { rebuilt, unknown } = rebuildTabs(['tm-d', 'tm-c', 'tm-a', 'tm-b'].map(survivor), storage, ids());
    expect(unknown).toEqual([]);
    expect(rebuilt.map(r => r.tab.title)).toEqual(['CPE', 'pwsh']);
    expect(rebuilt[0].tab).toMatchObject({ id: 'tb-cpe', titleIsCustom: true, titleColor: '#f00', notifyMuted: true });
    expect(layout(rebuilt[0].tree)).toEqual({ vertical: 34, panes: [['cpe-leader', 'new-tm-a'],
      { horizontal: 49, panes: [['cpe-orch1', 'new-tm-b'], ['cpe-qa1', 'new-tm-c']] }] });
    expect(terminalsIn(rebuilt[0].tree)[1]).toMatchObject({ titleColor: '#0f0', sessionKey: 'tm-b~44cf' });
    expect(rebuilt[1].tab).not.toHaveProperty('titleIsCustom');
  });

  it('closes the gap a dead shell left', () => {
    save('auto-terminal-state', closedWindow());
    const { rebuilt } = rebuildTabs(['tm-a', 'tm-c'].map(survivor), storage, ids());
    expect(layout(rebuilt[0].tree)).toEqual({ vertical: 34, panes: [['cpe-leader', 'new-tm-a'], ['cpe-qa1', 'new-tm-c']] });
  });

  it('uses the newest session that knows the shell, never a placeholder or another profile', () => {
    save('auto-terminal-state#old', closedWindow(1000));
    save('auto-terminal-state#new', { timestamp: 2000, tabs: [{ id: 't', title: 'moved' }], tabPanes: { t: term('tm-x', 'moved', { sessionKey: 'tm-a~44cf' }) } });
    save('auto-terminal-state#newest', { timestamp: 3000, tabs: [{ id: 'r', title: 'Recovered terminal' }], tabPanes: { r: term('tm-y', 'Recovered terminal', { sessionKey: 'tm-a~44cf' }) } });
    save('auto-terminal-state:alt', { timestamp: 4000, tabs: [{ id: 'o', title: 'not ours' }], tabPanes: { o: term('tm-a', 'not ours') } });
    expect(rebuildTabs([survivor('tm-a')], storage, ids()).rebuilt.map(r => r.tab.title)).toEqual(['moved']);
  });

  it('reports a shell nothing remembers, survives an unreadable session, and never reuses an open tab id', () => {
    storage.setItem('auto-terminal-state#bad', '{');
    save('auto-terminal-state#gone', closedWindow());
    const { rebuilt, unknown } = rebuildTabs(['tm-zzz', 'tm-d'].map(survivor), storage, ids(['tb-solo']));
    expect(unknown).toEqual([survivor('tm-zzz')]);
    expect(rebuilt[0].tab.id).not.toBe('tb-solo');
  });
});

it('still rebuilds from a session the orphan sweep deleted, for a week', () => {
  const day = 24 * 60 * 60 * 1000;
  save('auto-terminal-state#gone', closedWindow(day));
  sweepOrphanSessions(storage, ['w0'], raw => archiveSession(storage, raw, day));
  expect(storage.getItem('auto-terminal-state#gone')).toBeNull();
  expect(rebuildTabs([survivor('tm-d')], storage, ids()).rebuilt[0].tab.title).toBe('pwsh');
  archiveSession(storage, JSON.stringify({ tabs: [{ id: 'l', title: 'later' }], tabPanes: { l: term('tm-l', 'later') } }), 9 * day);
  expect(rebuildTabs([survivor('tm-d')], storage, ids()).rebuilt).toEqual([]);
  expect(rebuildTabs([survivor('tm-l')], storage, ids()).rebuilt[0].tab.title).toBe('later');
});

it('regroups tabs already saved as "Recovered terminal" and leaves the others alone', () => {
  save('auto-terminal-state', closedWindow());
  const lone = (id: string, origin: string) => [{ id, title: 'Recovered terminal', titleIsCustom: true }, term(`leaf-${origin}`, 'Recovered terminal', { sessionKey: `${origin}~1` })];
  const entries = [[{ id: 'mine', title: 'my tab' }, term('tm-m', 'my pane')], lone('r1', 'tm-b'), lone('r2', 'tm-zzz'), lone('r3', 'tm-a')] as any[];
  const session: any = { activeTabId: 'r3', paneTree: null, tabs: entries.map(e => e[0]), tabPanes: Object.fromEntries(entries.map(e => [e[0].id, e[1]])) };
  regroupRecoveredTabs(session, storage, ids().generateId);
  expect(session.tabs.map((t: any) => t.title)).toEqual(['my tab', 'CPE', 'Recovered terminal']);
  expect(layout(session.tabPanes['tb-cpe'])).toEqual({ vertical: 34, panes: [['cpe-leader', 'leaf-tm-a'], ['cpe-orch1', 'leaf-tm-b']] });
  expect(Object.keys(session.tabPanes).sort()).toEqual(['mine', 'r2', 'tb-cpe']);
  expect(session.activeTabId).toBe('tb-cpe');
  expect(session.paneTree).toBe(session.tabPanes['tb-cpe']);
});

it('collects one burst of announcements, each session once', () => {
  jest.useFakeTimers();
  const flush = jest.fn();
  const collect = recoveryCollector<{ sessionKey?: string }>(flush);
  collect({ sessionKey: 'a' }); jest.advanceTimersByTime(200);
  collect({ sessionKey: 'b' }); collect({ sessionKey: 'a' }); jest.advanceTimersByTime(299);
  expect(flush).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  expect(flush.mock.calls).toEqual([[[{ sessionKey: 'a' }, { sessionKey: 'b' }]]]);
  jest.useRealTimers();
});

it('shows a remembered split as one tab and an unknown session under the placeholder', () => {
  save('auto-terminal-state#gone', closedWindow());
  const tabs: any[] = []; const trees: any = {};
  const event = (origin: string) => ({ name: 'Recovered terminal', profile: 'default', processId: `new-${origin}`, rendererTerminalId: `new-${origin}`, sessionKey: `${origin}~44cf` });
  runRecoveredSessions([event('tm-a'), event('tm-zzz'), event('tm-b')], {
    storage, dispatch: () => {}, generateId: ids().generateId, registerExistingTerminal: () => {}, tabPanes: {},
    tabExists: () => false, activateOnApiCreate: true, tabCount: 1, addTab: t => tabs.push(t),
    addTabTree: ({ tabId, tree }) => { trees[tabId] = tree; }, setActiveTab: () => {}, setActiveTabId: () => {},
    titleColorForTerminal: () => undefined,
  });
  expect(tabs.map(t => [t.title, t.isActive])).toEqual([['CPE', false], ['Recovered terminal', true]]);
  expect(terminalsIn(trees[tabs[0].id]).map(p => p.sessionKey)).toEqual(['tm-a~44cf', 'tm-b~44cf']);
});

it('keeps the SSH connection of a pane and drops SSH fields that are not durable', () => {
  const ssh = { connectionId: 'c1', browserPath: '/srv', followCd: true, password: 'x' };
  save('auto-terminal-state#gone', { timestamp: 1, tabs: [{ id: 't', title: 'box' }], tabPanes: { t: term('tm-s', 'box', { ssh, sshLaunchConnectionId: 'c1' }) } });
  const { tree } = rebuildTabs([survivor('tm-s')], storage, ids()).rebuilt[0];
  expect(tree.ssh).toMatchObject({ connectionId: 'c1', browserPath: '/srv', followCd: true });
  expect(tree.ssh).not.toHaveProperty('password');
  expect(tree).not.toHaveProperty('sshLaunchConnectionId');
});

it('takes the admin mark from the running shell, not from the saved pane', () => {
  save('auto-terminal-state#gone', { timestamp: 1, tabs: [{ id: 't', title: 'two' }],
    tabPanes: { t: split('vertical', 50, term('tm-a', 'was admin', { elevated: true }), term('tm-b', 'admin')) } });
  const lone = (o: string, extra = {}) => term(`leaf-${o}`, 'x', { sessionKey: `${o}~1`, ...extra });
  const session: any = { tabs: [{ id: 'r1', title: 'Recovered terminal' }, { id: 'r2', title: 'Recovered admin terminal', elevated: true }],
    tabPanes: { r1: lone('tm-a'), r2: lone('tm-b', { elevated: true }) } };
  regroupRecoveredTabs(session, storage, ids().generateId);
  expect(terminalsIn(session.tabPanes.t).map(p => p.elevated)).toEqual([undefined, true]);
  expect(session.tabs).toMatchObject([{ title: 'two', elevated: true }]);
});

it('lets the sweep finish when there is no room to keep the session', () => {
  save('auto-terminal-state#gone', closedWindow());
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  storage.setItem = () => { throw new Error('QuotaExceededError'); };
  sweepOrphanSessions(storage, ['w0'], raw => archiveSession(storage, raw));
  expect(storage.getItem('auto-terminal-state#gone')).toBeNull();
  warn.mockRestore();
});
