import React, { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSelector, useStore } from 'react-redux';
import type { RootState } from '../../store';
import { applyView, filterSshConnections, selectSshSearchRows, type SshConnectionFilter } from '../../store/slices/sshSlice';
import type { SshConnection, SshConnectionInput } from '../../types/ssh';
import { bareSshHost, validateSshTarget, type SshTargetInput } from '../Settings/SshConnections/sshConnectionValidation';
import { refreshReadOnly, sshErrorMessage } from '../Settings/SshConnections/sshErrors';
import { sshPickerUnavailable, type SshPickerLaunch } from '../../services/sshPicker';
import { useDialogA11y } from '../UI/useDialogA11y';
import '../Settings/Automations/AutomationsPanel.css';
import '../UI/GlobalDialog.css';
import './SshHint.css';
import './AllSshConnectionsDialog.css';

export interface SshPickerInvocation {
  launch: SshPickerLaunch;
  invoker: HTMLElement | null;
  /** Open with Quick connect expanded and its Host field focused. */
  quickConnect?: boolean;
}

const PickerContext = createContext<((request: SshPickerInvocation) => void) | null>(null);
export const useOpenSshConnections = () => useContext(PickerContext);

export function SshConnectionsDialogHost({ children }: { children: React.ReactNode }) {
  const [request, setRequest] = useState<SshPickerInvocation | null>(null);
  const closePicker = () => setRequest(null);
  return <PickerContext.Provider value={setRequest}>
    {children}
    {request && <AllSshConnectionsDialog request={request} onClose={closePicker} />}
  </PickerContext.Provider>;
}

const filters: SshConnectionFilter[] = ['All', 'Bookmarked', 'Recent'];

function matchesTarget(connection: SshConnection, input: SshTargetInput) {
  return !connection.jumpConnectionId && connection.extraOptions.length === 0
    && bareSshHost(connection.host).toLowerCase() === bareSshHost(input.host).toLowerCase()
    && connection.port === input.port && connection.user === input.user
    && connection.auth === input.auth && connection.identityFile === input.identityFile;
}

export function AllSshConnectionsDialog({ request, onClose }: { request: SshPickerInvocation; onClose: () => void }) {
  const store = useStore<RootState>();
  const unavailable = useSelector(sshPickerUnavailable);
  const source = useSelector(selectSshSearchRows);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<SshConnectionFilter>('All');
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const submitted = useRef(false);
  const closed = useRef(false);
  const composing = useRef(false);
  const [draft, setDraft] = useState({ host: '', port: '22', user: '', auth: 'password' as SshTargetInput['auth'], identityFile: '' });
  const [quickOpen, setQuickOpen] = useState(!!request.quickConnect);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<ReturnType<typeof validateSshTarget>>({});
  const focusInvalid = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const hostInput = useRef<HTMLInputElement>(null);
  const resultOption = useRef<HTMLDivElement>(null);
  const tablist = useRef<HTMLDivElement>(null);
  const id = useId();
  const rows = filterSshConnections(source, filter, search);
  const activeIndex = selectedId ? rows.findIndex(row => row.connection.id === selectedId) : -1;
  const active = rows[Math.max(0, activeIndex)]?.connection.id;
  // Keep the visible id across replacements; do not revive an old id if it reappears.
  if (active !== selectedId) setSelectedId(active);
  const activeDescendant = active ? `${id}-result-${active}` : undefined;
  useLayoutEffect(() => {
    resultOption.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeDescendant]);

  useLayoutEffect(() => {
    if (focusInvalid.current) {
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      focusInvalid.current = false;
    }
  }, [fieldErrors]);

  const isOpen = () => !closed.current && !!dialog.current?.isConnected;
  const close = () => {
    closed.current = true;
    onClose();
  };
  useDialogA11y(dialog, { isOpen: true, initialFocus: request.quickConnect ? hostInput : searchInput, returnFocus: request.invoker, onCancel: close });

  const activate = () => {
    if (!active || submitted.current || composing.current || !isOpen()) return;
    const state = store.getState();
    // Store events can arrive before React has rendered the replacement rows.
    const why = sshPickerUnavailable(state);
    if (why) { setError(why); return; }
    if (!filterSshConnections(selectSshSearchRows(state), filter, search).some(row => row.connection.id === active)) return;

    submitted.current = true;
    const failure = request.launch(active);
    if (failure) {
      submitted.current = false;
      setError(failure);
    } else close();
  };

  const quickConnect = async () => {
    if (submitted.current || composing.current || !isOpen()) return;
    const state = store.getState();
    const why = sshPickerUnavailable(state);
    if (why) { setError(why); return; }
    const target: SshTargetInput = {
      ...draft, port: Number(draft.port), identityFile: draft.auth === 'keyFile' ? draft.identityFile : null,
    };
    const errors = validateSshTarget(target);
    setError(null);
    setFieldErrors(errors);
    if (Object.keys(errors).length) { focusInvalid.current = true; return; }

    const input: SshConnectionInput = {
      ...target, name: [...(target.user ? `${target.user}@${target.host}` : target.host)].slice(0, 80).join(''),
      folderId: null, jumpConnectionId: null, extraOptions: [], bookmarked: false,
    };
    const connections = state.ssh.view.connections;
    const api = window.electronAPI.ssh;
    if (!api) return;
    submitted.current = true;
    setBusy(true);
    try {
      let saved = connections.find(row => matchesTarget(row, input));
      if (!saved) {
        const reply = await api.upsertConnection(input);
        store.dispatch(applyView(reply));
        const previousIds = new Set(connections.map(row => row.id));
        // The full view can include concurrent inserts. The store also strips IPv6 brackets.
        saved = reply.view.connections.find(row => !previousIds.has(row.id) && matchesTarget(row, input)
          && row.name === input.name && row.folderId === null && !row.bookmarked);
      }
      if (!isOpen()) return;
      const live = store.getState();
      const blocked = sshPickerUnavailable(live);
      if (blocked) { setError(blocked); return; }
      const savedId = saved?.id;
      if (!savedId || !live.ssh.view.connections.some(row => row.id === savedId && matchesTarget(row, input))) {
        setError('The saved SSH connection could not be found.');
        return;
      }
      const failure = request.launch(savedId);
      if (failure) setError(failure);
      else close();
    } catch (failure) {
      if (isOpen()) setError(sshErrorMessage(failure));
      try { await refreshReadOnly(failure, api, reply => store.dispatch(applyView(reply))); }
      catch (refreshError) { if (isOpen()) setError(sshErrorMessage(refreshError)); }
    } finally {
      if (isOpen()) {
        submitted.current = false;
        setBusy(false);
      }
    }
  };

  const toggleQuick = () => setQuickOpen(open => !open);
  const changeField = <K extends keyof typeof draft,>(name: K, value: (typeof draft)[K]) => {
    setDraft(current => ({ ...current, [name]: value }));
    setFieldErrors(current => ({ ...current, [name === 'auth' ? 'identityFile' : name]: undefined }));
    setError(null);
  };
  const browse = async () => {
    try {
      const path = await window.electronAPI?.pickFile?.('Select SSH identity file');
      if (path && isOpen() && !submitted.current) changeField('identityFile', path);
    } catch (failure) { if (isOpen()) setError(sshErrorMessage(failure)); }
  };
  const locked = busy || !!unavailable;
  const field = (name: keyof typeof fieldErrors, label: string) => {
    const message = fieldErrors[name];
    const fieldId = `${id}-quick-${name}`;
    return <div className={`ssh-quick-field ssh-quick-${name}`}>
      <label htmlFor={fieldId}>{label}</label>
      <div className="ssh-quick-row">
        <input ref={name === 'host' ? hostInput : undefined} autoFocus={name === 'host'}
          className="setting-input" id={fieldId} name={name} type={name === 'port' ? 'number' : 'text'}
          value={draft[name]} disabled={locked} onChange={e => changeField(name, e.target.value)}
          aria-invalid={!!message} aria-describedby={message ? `${fieldId}-error` : undefined} />
        {name === 'identityFile' && <button type="button" className="au-btn" disabled={locked} onClick={browse}>Browse…</button>}
      </div>
      {message && <span role="alert" id={`${fieldId}-error`}>{message}</span>}
    </div>;
  };

  const onResultsKey = (e: React.KeyboardEvent) => {
    if (composing.current || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const index = Math.max(0, activeIndex);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1
      : e.key === 'ArrowUp' ? Math.max(0, index - 1)
      : e.key === 'ArrowDown' ? Math.min(rows.length - 1, index + 1) : null;
    if (next === null && e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    if (next !== null) setSelectedId(rows[next]?.connection.id);
    else if (!e.repeat && e.nativeEvent.keyCode !== 229) activate();
  };

  const changeSearch = (e: React.ChangeEvent<HTMLInputElement>) => {
    setError(null);
    setSearch(e.target.value);
  };
  const startComposition = () => { composing.current = true; };
  const endComposition = () => { composing.current = false; };
  const onFilterKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    const index = (filters.indexOf(filter) + (e.key === 'ArrowRight' ? 1 : -1) + filters.length) % filters.length;
    setFilter(filters[index]);
    tablist.current?.querySelectorAll('button')[index]?.focus();
  };

  return createPortal(
    <div className="global-dialog-overlay" onClick={close}>
      <div className="global-dialog-content ssh-picker" role="dialog" aria-modal="true"
        aria-labelledby={`${id}-title`} ref={dialog} tabIndex={-1}
        onClick={e => e.stopPropagation()}
        onCompositionStart={startComposition} onCompositionEnd={endComposition}
        onKeyDownCapture={e => {
          if (e.key === 'Enter' && (e.repeat || composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)) {
            e.preventDefault();
            e.stopPropagation();
          }
        }}>
        <div className="ssh-picker-head">
          <h3 id={`${id}-title`}>All SSH Connections</h3>
          <span role="status">{rows.length} {rows.length === 1 ? 'connection' : 'connections'}</span>
        </div>
        <div className="ssh-picker-tools">
          <input id={`${id}-search`} ref={searchInput} type="search" role="combobox"
            aria-label="Search SSH connections" placeholder="Search name, host or folder"
            aria-controls={`${id}-results`} aria-expanded="true" aria-autocomplete="list" aria-activedescendant={activeDescendant}
            value={search} onChange={changeSearch}
            onKeyDown={onResultsKey} />
          <div ref={tablist} role="tablist" aria-label="Connection filter" className="au-seg" onKeyDown={onFilterKey}>
            {filters.map(value => <button key={value} type="button" role="tab" id={`${id}-${value}`}
              aria-controls={`${id}-panel`} aria-selected={filter === value} className={filter === value ? 'on' : undefined}
              tabIndex={filter === value ? 0 : -1} onClick={() => setFilter(value)}>{value}</button>)}
          </div>
        </div>
        <div className="ssh-picker-panel" id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${filter}`}>
          {unavailable && <p role="status">{unavailable}</p>}
          {!rows.length && !unavailable && <p>No matching SSH connections.</p>}
          <div className="ssh-picker-results" role="listbox" aria-label="Saved SSH connections" id={`${id}-results`}
            aria-activedescendant={activeDescendant} tabIndex={0} onKeyDown={onResultsKey}>
            {rows.map(({ connection, host, breadcrumb }) => (
              <div key={connection.id} role="option" id={`${id}-result-${connection.id}`}
                ref={active === connection.id ? resultOption : undefined}
                aria-selected={active === connection.id} onClick={() => setSelectedId(connection.id)}>
                <span className="ssh-picker-name"><strong>{connection.name}</strong><span>{host}</span></span>
                <span className="ssh-picker-folder">{breadcrumb || 'Top level'}</span>
                {connection.bookmarked && <span className="ssh-picker-star" role="img" aria-label="Bookmarked">★</span>}
              </div>
            ))}
          </div>
        </div>
        <section className="ssh-quick">
          <h4><button type="button" className="ssh-quick-toggle" aria-expanded={quickOpen} aria-controls={`${id}-quick`} onClick={toggleQuick}>
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6"><path d={quickOpen ? 'M2 4l4 4 4-4' : 'M4 2l4 4-4 4'} /></svg>
            <span id={`${id}-quick-title`}>Quick connect</span><small>to a server that isn&apos;t in the list</small>
          </button></h4>
          {quickOpen && <form id={`${id}-quick`} ref={form} aria-labelledby={`${id}-quick-title`} noValidate
            onSubmit={e => { e.preventDefault(); void quickConnect(); }}
            onKeyDown={e => {
              if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement)) return;
              e.preventDefault();
              e.stopPropagation();
              void quickConnect();
            }}>
            <div className="ssh-quick-grid">
              {field('host', 'Host')}
              {field('port', 'Port')}
              {field('user', 'User')}
            </div>
            <div className="ssh-quick-actions">
              <div className="ssh-quick-field ssh-quick-auth">
                <div className="ssh-quick-label">
                  <label htmlFor={`${id}-quick-auth`}>Authentication</label>
                  {draft.auth === 'password' && <>
                    <span className="ssh-hint" tabIndex={0} role="img" aria-label="About password sign-in" aria-describedby={`${id}-quick-auth-help`}>i</span>
                    <span className="ssh-hint-text" role="tooltip" id={`${id}-quick-auth-help`}>Enter your password in the terminal pane after host verification.</span>
                  </>}
                </div>
                <select className="setting-input" id={`${id}-quick-auth`} value={draft.auth} disabled={locked}
                  aria-describedby={draft.auth === 'password' ? `${id}-quick-auth-help` : undefined}
                  onChange={e => changeField('auth', e.target.value as SshTargetInput['auth'])}>
                  <option value="password">Ask for password</option>
                  <option value="keyFile">Key file</option>
                  <option value="agent">SSH agent</option>
                </select>
              </div>
              <button type="submit" className="au-btn primary" disabled={locked}>Quick connect</button>
            </div>
            {draft.auth === 'keyFile' && field('identityFile', 'Identity file')}
          </form>}
        </section>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-footer">
          <button type="button" className="au-btn ssh-picker-manage" onClick={() => {
            close();
            void import('../../services/openSettings').then(({ openSettingsTab }) => openSettingsTab('ssh'));
          }}>Manage connections…</button>
          <button type="button" className="au-btn" onClick={close}>Cancel</button>
          <button type="button" className={`au-btn${quickOpen ? '' : ' primary'}`} title="Connect to the selected saved connection"
            disabled={!active || locked} onClick={activate}>Connect</button>
        </div>
      </div>
    </div>, document.body,
  );
}
