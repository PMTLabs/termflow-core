/**
 * Puts terminals that outlived their window back into the tabs and splits they were in.
 *
 * Closing one window of several leaves its shells running on the pty-host. The next
 * start finds them with no pane, and the backend can only offer each one as a lone
 * "Recovered terminal": the host knows nothing about tabs. The closed window's saved
 * session does, so the tab, its splits and its names are rebuilt from there.
 */

import { currentProfile, scopedKey } from './profileScope';
import type { KeyValueStore } from './sessionKeepSet';
import { sanitizePaneSshFields } from './sshPanePersistence';
import { windowIdFromSessionKey } from './windowScope';
import type { PaneNode } from '../store/slices/panesSlice';
import type { Tab } from '../store/slices/tabsSlice';

/** What the backend names a recovered tab (`announce_recovered` in host_port.rs). */
const PLACEHOLDERS = new Set(['Recovered terminal', 'Recovered admin terminal']);

/** Sessions the orphan sweep deleted are kept this long for their terminals to be found. */
const ARCHIVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type Session = { tabs?: Tab[]; tabPanes?: Record<string, PaneNode | null>; timestamp?: number };

/** A live shell with no pane: the leaf it will be shown under, and the host's key for it. */
export interface Survivor {
  terminalId: string;
  sessionKey: string;
  elevated?: boolean;
}

export interface RebuiltTab {
  tab: Tab;
  tree: PaneNode;
  survivors: Survivor[];
}

export interface RebuildIds {
  tabExists: (id: string) => boolean;
  generateId: (prefix: 'tb' | 'pn') => string;
}

const archiveKey = (): string => scopedKey('auto-terminal-closed-sessions', currentProfile().scope);

/** Host keys are `<leaf>~<unique>`; a legacy key is the leaf itself. */
const originOf = (sessionKey: string): string => sessionKey.split('~')[0];

const originOfPane = (pane: PaneNode): string | undefined =>
  pane.sessionKey ? originOf(pane.sessionKey) : pane.terminalId;

export function terminalsIn(node: PaneNode | null | undefined): PaneNode[] {
  if (!node || typeof node !== 'object') return [];
  if (node.type === 'terminal') return [node];
  return Array.isArray(node.children) ? node.children.flatMap(terminalsIn) : [];
}

function parse<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return (JSON.parse(raw) as T) ?? undefined;
  } catch {
    return undefined;
  }
}

const archivedSessions = (storage: KeyValueStore): Session[] => {
  const archive = parse<Session[]>(storage.getItem(archiveKey()));
  return Array.isArray(archive) ? archive : [];
};

/** Every saved session of this profile, newest first. */
function savedSessions(storage: KeyValueStore): Session[] {
  const sessions = archivedSessions(storage);
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key === null || windowIdFromSessionKey(key) === null) continue;
    const session = parse<Session>(storage.getItem(key));
    if (session) sessions.push(session);
  }
  return sessions.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
}

/** The saved tree with only the panes `replace` returns something for. */
function keepPanes(node: PaneNode, replace: (pane: PaneNode) => PaneNode | undefined): PaneNode | undefined {
  if (node.type === 'terminal') return replace(node);
  const children = (node.children ?? []).flatMap(child => keepPanes(child, replace) ?? []);
  // A split left with one side collapses into it, as closing the other pane does.
  return children.length > 1 ? { ...node, children } : children[0];
}

/**
 * The saved tabs that held `survivors`, holding only them. Whatever no saved session
 * knows is returned in `unknown`.
 */
export function rebuildTabs(
  survivors: Survivor[],
  storage: KeyValueStore,
  ids: RebuildIds,
): { rebuilt: RebuiltTab[]; unknown: Survivor[] } {
  const homes = savedSessions(storage).flatMap(session =>
    (Array.isArray(session.tabs) ? session.tabs : [])
      .filter(tab => tab?.id && !PLACEHOLDERS.has(tab.title))
      .map(tab => {
        const tree = session.tabPanes?.[tab.id];
        return { tab, tree, origins: new Set(terminalsIn(tree).map(originOfPane)) };
      }));

  const groups = new Map<(typeof homes)[number], Map<string, Survivor>>();
  const unknown: Survivor[] = [];
  for (const survivor of survivors) {
    const origin = originOf(survivor.sessionKey);
    const home = homes.find(h => h.origins.has(origin));
    const group = home && (groups.get(home) ?? new Map<string, Survivor>());
    if (!home || !group || group.has(origin)) {
      unknown.push(survivor);
      continue;
    }
    group.set(origin, survivor);
    groups.set(home, group);
  }

  const taken = new Set<string>();
  const rebuilt = homes.filter(home => groups.has(home)).map(home => {
    const { tab, tree } = home;
    const group = groups.get(home)!;
    const id = taken.has(tab.id) || ids.tabExists(tab.id) ? ids.generateId('tb') : tab.id;
    taken.add(id);
    const kept = keepPanes(tree!, pane => {
      const survivor = group.get(originOfPane(pane) ?? '');
      if (!survivor) return undefined;
      group.delete(originOfPane(pane)!); // one pane per shell, however the tree was saved
      const { seededForTabId: _seededForTabId, elevated: _elevated, ...saved } = sanitizePaneSshFields(pane);
      return {
        ...saved,
        id: ids.generateId('pn'),
        terminalId: survivor.terminalId,
        sessionKey: survivor.sessionKey,
        ...(survivor.elevated ? { elevated: true } : {}),
      };
    })!;
    const panes = terminalsIn(kept);
    const members = survivors.filter(s => panes.some(p => p.terminalId === s.terminalId));
    const { titleIsCustom, titleColor, notifyMuted, colorSchemaId } = tab;
    return {
      tab: {
        id,
        title: tab.title,
        shellType: tab.shellType,
        icon: tab.icon,
        isActive: false,
        ...(titleIsCustom ? { titleIsCustom } : {}),
        ...(titleColor ? { titleColor } : {}),
        ...(notifyMuted ? { notifyMuted } : {}),
        ...(colorSchemaId ? { colorSchemaId } : {}),
        ...(members.some(s => s.elevated) ? { elevated: true } : {}),
      },
      tree: kept,
      survivors: members,
    };
  });
  return { rebuilt, unknown };
}

/** Keep a session that is about to be deleted: its terminals may still be running. */
export function archiveSession(
  storage: KeyValueStore & { setItem(key: string, value: string): void },
  rawSession: string | null,
  now: number = Date.now(),
): void {
  const session = parse<Session>(rawSession);
  if (!session?.tabs?.length || !session.tabPanes) return;
  const { tabs, tabPanes, timestamp = now } = session;
  const recent = archivedSessions(storage).filter(s => now - (s.timestamp ?? 0) < ARCHIVE_MAX_AGE_MS);
  try {
    storage.setItem(archiveKey(), JSON.stringify([...recent, { tabs, tabPanes, timestamp }]));
  } catch (e) {
    // Storage is full: the sweep must still delete the session, or it never frees any.
    console.warn('Could not keep a closed window\'s tabs:', e);
  }
}

/**
 * Regroup, in place, the "Recovered terminal" tabs of a saved session. A version that did
 * not rebuild tabs saved them that way, and they would otherwise stay so for good.
 */
export function regroupRecoveredTabs(
  session: { tabs: Tab[]; tabPanes?: Record<string, PaneNode | null>; activeTabId?: string | null; paneTree?: PaneNode | null },
  storage: KeyValueStore,
  generateId: RebuildIds['generateId'],
): void {
  const trees = session.tabPanes;
  if (!trees || !Array.isArray(session.tabs)) return;
  const lone = new Map<string, Tab>();
  const survivors: Survivor[] = [];
  for (const tab of session.tabs) {
    const tree = trees[tab.id];
    if (!PLACEHOLDERS.has(tab.title) || tree?.type !== 'terminal' || !tree.terminalId || !tree.sessionKey) continue;
    lone.set(tree.terminalId, tab);
    survivors.push({ terminalId: tree.terminalId, sessionKey: tree.sessionKey, elevated: tree.elevated === true });
  }
  if (survivors.length === 0) return;

  const open = new Set(session.tabs.map(t => t.id));
  const { rebuilt } = rebuildTabs(survivors, storage, { tabExists: id => open.has(id), generateId });
  if (rebuilt.length === 0) return;
  const replaced = new Set(rebuilt.flatMap(r => r.survivors.map(s => lone.get(s.terminalId)!)));
  const active = rebuilt.find(r => r.survivors.some(s => lone.get(s.terminalId)!.id === session.activeTabId));
  const at = session.tabs.findIndex(tab => replaced.has(tab));
  const before = session.tabs.slice(0, at);
  const after = session.tabs.slice(at).filter(tab => !replaced.has(tab));
  replaced.forEach(tab => delete trees[tab.id]);
  rebuilt.forEach(({ tab, tree }) => { trees[tab.id] = tree; });
  session.tabs = [...before, ...rebuilt.map(r => r.tab), ...after];
  if (active) {
    session.activeTabId = active.tab.id;
    session.paneTree = active.tree;
  }
}

/** Survivors are announced one event at a time; a tab can only be rebuilt from all of its own. */
const COLLECT_MS = 300;

export function recoveryCollector<T extends { sessionKey?: string }>(flush: (events: T[]) => void) {
  let events = new Map<string, T>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (event: T): void => {
    events.set(event.sessionKey!, event);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const collected = [...events.values()];
      events = new Map();
      flush(collected);
    }, COLLECT_MS);
  };
}
