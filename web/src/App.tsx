import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  pairDevice, parsePairingLink, RemoteClient, RemoteClientError,
  type ClientState, type DeviceCredentials, type PairingLink, type SocketFactory, type WebSocketLike,
} from '../../src/remote/shared/client.js';
import { b64url, randomId, utf8 } from '../../src/remote/shared/encoding.js';
import { MAX_PROMPT_CHARS, type ApprovalView, type AuthStatusView, type HostInfoView, type QueueEntryView, type SessionEventEnvelope, type SessionView, type UsageView } from '../../src/remote/shared/protocol.js';
import { applyEvent, emptySession, STATUS_LABEL, usd, type SessionState } from './model.js';
import { deviceIdentity, forgetHost, loadHosts, saveHost, updateToken } from './store.js';
import { loginAvailable, logout, refreshAccess, sameRelay, startLogin, takePendingPair } from './auth.js';

const socket: SocketFactory = (url) => new WebSocket(url) as unknown as WebSocketLike;
const MODES = ['plan', 'default', 'acceptEdits', 'bypass', 'fullbypass'] as const;
const RANK: Record<string, number> = { plan: 0, default: 1, acceptEdits: 2, bypass: 3, fullbypass: 4 };

type Panel = 'chat' | 'approvals' | 'tasks' | 'cost' | 'diff' | 'host';

function errText(e: unknown): string {
  if (e instanceof RemoteClientError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

function timeAgo(ts?: number): string {
  if (!ts) return '-';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.round(s / 60)}분 전`;
  return new Date(ts).toLocaleString();
}

const CONN_LABEL: Record<ClientState, string> = {
  connecting: '연결 중', online: '연결됨', reconnecting: '재연결 중', host_offline: '호스트 오프라인', closed: '연결 종료', revoked: '기기 권한 해제됨', failed: '연결 실패',
};

/** Tracks one in-flight request per action key and reuses its request ID on retry. */
function useActions(client: RemoteClient | undefined, report: (msg: string) => void) {
  const ids = useRef(new Map<string, string>());
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const run = useCallback(async <T,>(key: string, method: Parameters<RemoteClient['request']>[0], params: Record<string, unknown>, opts: { keepIdOnError?: boolean } = {}): Promise<T | undefined> => {
    if (!client) return undefined;
    if (busy[key]) return undefined;
    let id = ids.current.get(key);
    if (!id) { id = randomId(); ids.current.set(key, id); }
    setBusy(b => ({ ...b, [key]: true }));
    try {
      const result = await client.request<T>(method, params, id);
      ids.current.delete(key);
      return result;
    } catch (e) {
      // A timeout may mean the host did run it: keep the ID so a retry is deduplicated.
      if (!(opts.keepIdOnError && e instanceof RemoteClientError && e.code === 'timeout')) ids.current.delete(key);
      report(errText(e));
      return undefined;
    } finally {
      setBusy(b => { const n = { ...b }; delete n[key]; return n; });
    }
  }, [client, busy, report]);
  const forget = useCallback((key: string) => { ids.current.delete(key); }, []);
  return { run, busy, forget };
}

export function App() {
  const [hosts, setHosts] = useState<DeviceCredentials[] | undefined>();
  const [pairing, setPairing] = useState<PairingLink | undefined>();
  const [pairError, setPairError] = useState<string>();
  const [active, setActive] = useState<string>();

  useEffect(() => {
    loadHosts().then(h => { setHosts(h); if (h.length && !active) setActive(h[0].hostId); }).catch(e => setPairError(errText(e)));
    const read = () => {
      const login = /(?:^#|&)login=(ok|denied|failed)\b/.exec(location.hash)?.[1];
      if (login) {
        history.replaceState(null, '', location.pathname + location.search);
        if (login !== 'ok') setPairError(login === 'denied' ? 'NS Account 연결을 거부했어요.' : 'NS Account 로그인에 실패했어요. 다시 시도하세요.');
        // Resume a pairing that was waiting for the sign-in (this tab only).
        const pending = takePendingPair();
        if (pending) { try { setPairing(parsePairingLink(pending)); } catch (e) { setPairError(errText(e)); } }
        return;
      }
      if (!location.hash.includes('pair=')) return;
      try { setPairing(parsePairingLink(location.hash)); setPairError(undefined); } catch (e) { setPairError(errText(e)); }
      // Remove the one-time code from the address bar and history.
      history.replaceState(null, '', location.pathname + location.search);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);

  if (!hosts) return <div className="center muted">불러오는 중…</div>;
  if (pairing) {
    return <PairScreen link={pairing} onCancel={() => setPairing(undefined)} onPaired={async (creds) => {
      await saveHost(creds);
      const h = await loadHosts();
      setHosts(h); setActive(creds.hostId); setPairing(undefined);
    }} />;
  }
  const host = hosts.find(h => h.hostId === active);
  if (!host) return <Welcome error={pairError} hosts={hosts} onPick={setActive} onLink={(s) => {
    try { setPairing(parsePairingLink(s)); setPairError(undefined); } catch (e) { setPairError(errText(e)); }
  }} />;
  return <HostView key={host.hostId} creds={host} hosts={hosts} onSwitch={setActive} onForget={async () => {
    await forgetHost(host.hostId);
    const h = await loadHosts();
    setHosts(h); setActive(h[0]?.hostId);
  }} onAdd={() => setActive(undefined)} />;
}

function Welcome({ error, hosts, onPick, onLink }: { error?: string; hosts: DeviceCredentials[]; onPick: (id: string) => void; onLink: (s: string) => void }) {
  const [text, setText] = useState('');
  return (
    <div className="center">
      <div className="card narrow">
        <h1>NOAHSOFT Code Remote</h1>
        <p className="muted">호스트 터미널에서 <code>cvp remote-control</code> 또는 <code>/remote pair</code>를 실행해 받은 페어링 링크를 여세요. 링크는 한 번만, 짧은 시간 동안 쓸 수 있어요.</p>
        {error && <p className="error">{error}</p>}
        <form onSubmit={e => { e.preventDefault(); onLink(text.trim()); }}>
          <label>페어링 링크<input value={text} onChange={e => setText(e.target.value)} placeholder="https://…#pair=…" autoComplete="off" /></label>
          <button className="primary" disabled={!text.trim()}>페어링</button>
        </form>
        {hosts.length > 0 && <>
          <h2>페어링된 호스트</h2>
          <ul className="list">{hosts.map(h => <li key={h.hostId}><button onClick={() => onPick(h.hostId)}>{h.hostName}</button> <span className="muted mono">{h.hostFingerprint.slice(0, 12)}</span></li>)}</ul>
        </>}
      </div>
    </div>
  );
}

function PairScreen({ link, onPaired, onCancel }: { link: PairingLink; onPaired: (c: DeviceCredentials) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState(() => `${/Mobile|Android|iPhone/i.test(navigator.userAgent) ? '휴대폰' : '브라우저'} ${new Date().toLocaleDateString()}`);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  // Production relays sign devices in with NS Account through this page's relay.
  const [nsLogin, setNsLogin] = useState(false);
  useEffect(() => { if (!link.t && sameRelay(link.r)) loginAvailable().then(setNsLogin); }, [link]);
  const submit = async () => {
    setBusy(true); setErr(undefined);
    try {
      let accountToken = link.t ?? (token.trim() || undefined);
      if (!accountToken && nsLogin) {
        accountToken = await refreshAccess();
        if (!accountToken) { startLogin(`#pair=${b64url(utf8(JSON.stringify(link)))}`); return; }
      }
      const identity = await deviceIdentity();
      const creds = await pairDevice({ link, identity, name: name.trim(), socket, token: accountToken });
      await onPaired(creds);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="center">
      <div className="card narrow">
        <h1>기기 페어링</h1>
        <p>호스트 지문: <code className="mono">{link.f}</code></p>
        <p className="muted">호스트 터미널에 표시된 지문과 같은지 확인하세요. 다르면 페어링하지 마세요.</p>
        <p className="muted">Relay: {link.r} · 만료 {new Date(link.x).toLocaleTimeString()}</p>
        <label>이 기기 이름<input value={name} maxLength={60} onChange={e => setName(e.target.value)} /></label>
        {!link.t && !nsLogin && <label>NS Account 토큰<input value={token} type="password" autoComplete="off" onChange={e => setToken(e.target.value)} /></label>}
        {nsLogin && <p className="muted">NS Account로 로그인한 뒤 페어링해요. 로그인 화면에서 돌아오면 지문을 다시 확인하고 페어링을 누르세요.</p>}
        {err && <p className="error">{err}</p>}
        <div className="row">
          <button className="primary" disabled={busy || !name.trim() || (!link.t && !nsLogin && !token.trim())} onClick={submit}>{busy ? '페어링 중…' : '페어링'}</button>
          <button onClick={onCancel} disabled={busy}>취소</button>
        </div>
      </div>
    </div>
  );
}

type Sessions = Record<string, SessionState>;
type Action =
  | { t: 'event'; e: SessionEventEnvelope }
  | { t: 'snapshot'; sessionId: string; session?: SessionView; approvals?: ApprovalView[]; queue?: { queue: QueueEntryView[]; paused: boolean }; reset: boolean }
  | { t: 'views'; sessions: SessionView[] };

function reducer(state: Sessions, a: Action): Sessions {
  switch (a.t) {
    case 'event': return { ...state, [a.e.sessionId]: applyEvent(state[a.e.sessionId] ?? emptySession(), a.e) };
    case 'snapshot': {
      const prev = a.reset ? emptySession() : (state[a.sessionId] ?? emptySession());
      const approvals = a.approvals ? Object.fromEntries(a.approvals.map(x => [x.approvalId, x])) : prev.approvals;
      return { ...state, [a.sessionId]: { ...prev, view: a.session ?? prev.view, approvals, queue: a.queue?.queue ?? prev.queue, queuePaused: a.queue?.paused ?? prev.queuePaused } };
    }
    case 'views': {
      const next = { ...state };
      for (const v of a.sessions) next[v.sessionId] = { ...(next[v.sessionId] ?? emptySession()), view: v };
      return next;
    }
  }
}

function HostView({ creds, hosts, onSwitch, onForget, onAdd }: { creds: DeviceCredentials; hosts: DeviceCredentials[]; onSwitch: (id: string) => void; onForget: () => void; onAdd: () => void }) {
  const [client, setClient] = useState<RemoteClient>();
  const [conn, setConn] = useState<{ state: ClientState; detail?: string }>({ state: 'connecting' });
  const [info, setInfo] = useState<HostInfoView>();
  const [auth, setAuth] = useState<AuthStatusView>();
  const [list, setList] = useState<SessionView[]>([]);
  const [sessions, dispatch] = useReducer(reducer, {});
  const [selected, setSelected] = useState<string>();
  const [panel, setPanel] = useState<Panel>('chat');
  const [toast, setToast] = useState<string>();
  const [banner, setBanner] = useState<string>();
  const report = useCallback((m: string) => { setToast(m); }, []);
  const actions = useActions(client, report);
  const [nsLogin, setNsLogin] = useState(false);
  useEffect(() => { if (sameRelay(creds.relayUrl)) loginAvailable().then(setNsLogin); }, [creds.relayUrl]);

  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(undefined), 6000); return () => clearTimeout(t); }, [toast]);

  useEffect(() => {
    let disposed = false;
    let c: RemoteClient | undefined;
    (async () => {
      const identity = await deviceIdentity();
      if (disposed) return;
      c = new RemoteClient({
        creds, identity, socket, clientName: `web/${navigator.userAgent.slice(0, 80)}`,
        onState: (state, detail) => setConn({ state, detail }),
        onHello: (h) => { setInfo(h); setAuth(h.auth); setList(h.sessions); dispatch({ t: 'views', sessions: h.sessions }); },
        onSessionEvent: (e) => dispatch({ t: 'event', e }),
        onHostEvent: (e) => {
          if (e.kind === 'sessions') { setList(e.sessions); dispatch({ t: 'views', sessions: e.sessions }); }
          else if (e.kind === 'auth') setAuth(e.auth);
          else if (e.kind === 'emergency_stop') setBanner(`긴급 중지됨 · ${e.by}${e.reason ? ` · ${e.reason}` : ''}`);
        },
        onGap: (sessionId) => setToast(`세션 ${sessionId.slice(0, 8)}의 일부 이벤트가 호스트 버퍼에서 사라져 화면을 다시 불러왔어요.`),
        // The relay's short-lived account token is renewed from the NS Account sign-in cookie.
        ...(sameRelay(creds.relayUrl) ? {
          refreshToken: () => refreshAccess(),
          onTokenRefreshed: (t: string) => updateToken(creds.hostId, t),
        } : {}),
      });
      setClient(c);
      try { await c.connect(); } catch (e) {
        if (c.state !== 'revoked') { setConn({ state: c.state === 'host_offline' ? 'host_offline' : 'failed', detail: errText(e) }); }
      }
    })().catch(e => setConn({ state: 'failed', detail: errText(e) }));
    const onVisible = () => { if (document.visibilityState === 'visible' && c && c.state !== 'online') c.reconnectNow(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => { disposed = true; document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('online', onVisible); c?.close(); };
  }, [creds]);

  // Retry manually when the first connect failed (host offline etc.).
  const retry = () => { if (!client) return; client.connect().catch(e => setConn({ state: client.state === 'host_offline' ? 'host_offline' : 'failed', detail: errText(e) })); };

  useEffect(() => {
    if (!selected && list.length) setSelected(list[0].sessionId);
    if (selected && list.length && !list.some(s => s.sessionId === selected)) setSelected(list[0]?.sessionId);
  }, [list, selected]);

  // Subscribe to the selected session; the client resumes from the last seq after reconnects.
  useEffect(() => {
    if (!client || !selected || conn.state !== 'online') return;
    let cancelled = false;
    client.subscribe(selected).then(r => {
      if (cancelled) return;
      dispatch({ t: 'snapshot', sessionId: selected, session: r.session as SessionView, approvals: r.approvals as ApprovalView[], queue: r.queue as { queue: QueueEntryView[]; paused: boolean }, reset: false });
    }).catch(e => report(errText(e)));
    return () => { cancelled = true; };
  }, [client, selected, conn.state === 'online']);

  const current = selected ? sessions[selected] : undefined;
  const allApprovals = useMemo(() => Object.values(sessions).flatMap(s => Object.values(s.approvals)), [sessions]);
  const caps = info?.device.capabilities ?? [];
  const can = (c: string) => caps.includes(c as never);

  const estop = async () => {
    if (!confirm('호스트의 모든 세션 작업을 중단하고 대기 중인 승인을 모두 거부할까요?')) return;
    const r = await actions.run('estop', 'host.emergencyStop', { reason: '원격 긴급 중지' }, { keepIdOnError: true });
    if (r) setBanner('긴급 중지를 요청했어요.');
  };

  const nav: Array<[Panel, string, number?]> = [
    ['chat', '대화'], ['approvals', '승인', allApprovals.length], ['tasks', '작업'], ['cost', '비용'], ['diff', '변경'], ['host', '연결'],
  ];

  return (
    <div className={`app panel-${panel}`}>
      <header className="top">
        <div className="brand">
          <select value={creds.hostId} onChange={e => e.target.value === '+' ? onAdd() : onSwitch(e.target.value)} aria-label="호스트">
            {hosts.map(h => <option key={h.hostId} value={h.hostId}>{h.hostName}</option>)}
            <option value="+">+ 호스트 추가</option>
          </select>
          <span className={`dot ${conn.state}`} title={conn.detail}>{CONN_LABEL[conn.state]}</span>
          {auth && <AuthBadge auth={auth} />}
        </div>
        <div className="row">
          {(conn.state === 'failed' || conn.state === 'host_offline') && <button onClick={retry}>다시 연결</button>}
          {conn.state === 'failed' && nsLogin && <button onClick={() => startLogin()}>NS Account 로그인</button>}
          {can('control') && <button className="danger" disabled={conn.state !== 'online' || actions.busy.estop} onClick={estop}>긴급 중지</button>}
        </div>
      </header>
      {conn.state === 'revoked' && <div className="banner error">이 기기의 접근 권한이 해제되었어요. 다시 사용하려면 호스트에서 새로 페어링하세요. <button onClick={onForget}>이 호스트 지우기</button></div>}
      {banner && <div className="banner warn">{banner} <button onClick={() => setBanner(undefined)}>닫기</button></div>}
      {conn.state !== 'online' && conn.state !== 'revoked' && <div className="banner muted">{CONN_LABEL[conn.state]}{conn.detail ? ` · ${conn.detail}` : ''} — 끊긴 동안 대기 중인 승인은 자동 허용되지 않아요.</div>}

      <aside className="sidebar">
        <SessionList list={list} selected={selected} onSelect={(id) => { setSelected(id); setPanel('chat'); }} />
        {can('control') && <NewSession run={actions.run} busy={!!actions.busy.create} ceiling={list[0]?.permissionCeiling} onCreated={(v) => setSelected(v.sessionId)} />}
      </aside>

      <main className="main">
        {current?.view ? <Conversation s={current} run={actions.run} busy={actions.busy} can={can} forget={actions.forget} /> : <div className="center muted">세션을 선택하세요.</div>}
      </main>

      <section className="side">
        <nav className="tabs">{nav.filter(([p]) => p !== 'chat').map(([p, label, n]) => <button key={p} className={panel === p ? 'on' : ''} onClick={() => setPanel(p)}>{label}{n ? <span className="badge">{n}</span> : null}</button>)}</nav>
        <div className="side-body">
          {(panel === 'approvals' || panel === 'chat') && <Approvals approvals={allApprovals} run={actions.run} busy={actions.busy} canApprove={can('approve')} />}
          {panel === 'tasks' && selected && client && <Tasks client={client} sessionId={selected} run={actions.run} canControl={can('control')} running={current?.view?.runningTasks ?? 0} />}
          {panel === 'cost' && selected && client && <Cost client={client} sessionId={selected} seq={current?.view?.seq} auth={auth} />}
          {panel === 'diff' && selected && client && <Diff client={client} sessionId={selected} seq={current?.view?.seq} />}
          {panel === 'host' && <HostPanel info={info} creds={creds} client={client} run={actions.run} isAdmin={can('admin')} onForget={onForget} conn={conn.state} nsLogin={nsLogin} report={report} />}
        </div>
      </section>

      <nav className="bottom">{nav.map(([p, label, n]) => <button key={p} className={panel === p ? 'on' : ''} onClick={() => setPanel(p)}>{p === 'host' ? '세션' : label}{n ? <span className="badge">{n}</span> : null}</button>)}</nav>
      {toast && <div className="toast" role="status" onClick={() => setToast(undefined)}>{toast}</div>}
    </div>
  );
}

function AuthBadge({ auth }: { auth: AuthStatusView }) {
  const label = { ok: '인증 정상', refresh_failed: '인증 갱신 실패', expired: '인증 만료', error: '인증 오류', unknown: '인증 상태 미확인' }[auth.state];
  const tone = auth.state === 'ok' ? 'ok' : auth.state === 'unknown' ? 'muted' : 'bad';
  const exp = auth.expiresAt ? ` · 만료 ${new Date(auth.expiresAt).toLocaleTimeString()}` : '';
  return <span className={`pill ${tone}`} title={auth.detail}>{auth.mode === 'wif' ? 'WIF' : 'API Key'} · {label}{exp}</span>;
}

type Run = ReturnType<typeof useActions>['run'];

function SessionList({ list, selected, onSelect }: { list: SessionView[]; selected?: string; onSelect: (id: string) => void }) {
  return (
    <div>
      <h2>세션</h2>
      {!list.length && <p className="muted">실행 중인 세션이 없어요.</p>}
      <ul className="sessions">
        {list.map(s => (
          <li key={s.sessionId} className={s.sessionId === selected ? 'on' : ''}>
            <button onClick={() => onSelect(s.sessionId)}>
              <strong>{s.title}</strong>
              <span className={`status ${s.status}`}>{STATUS_LABEL[s.status] ?? s.status}</span>
              <small className="muted">{s.kind === 'attached' ? '터미널' : '헤드리스'} · {s.permissionMode} · {usd(s.costUsd)}{s.pendingApprovals ? ` · 승인 ${s.pendingApprovals}` : ''}{s.queueLength ? ` · 대기 ${s.queueLength}` : ''}</small>
              <small className="muted mono ellipsis">{s.cwd}</small>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function NewSession({ run, busy, ceiling, onCreated }: { run: Run; busy: boolean; ceiling?: string; onCreated: (v: SessionView) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState('default');
  const [resume, setResume] = useState('');
  if (!open) return <button className="wide" onClick={() => setOpen(true)}>+ 새 세션</button>;
  const allowed = MODES.filter(m => ceiling === undefined || RANK[m] <= (RANK[ceiling] ?? 1));
  return (
    <form className="card" onSubmit={async e => {
      e.preventDefault();
      const params: Record<string, unknown> = { mode };
      if (title.trim()) params.title = title.trim();
      if (resume.trim()) params.resume = resume.trim();
      const v = await run<SessionView>('create', 'sessions.create', params, { keepIdOnError: true });
      if (v) { onCreated(v); setOpen(false); setTitle(''); setResume(''); }
    }}>
      <label>제목<input value={title} maxLength={100} onChange={e => setTitle(e.target.value)} /></label>
      <label>권한 모드<select value={mode} onChange={e => setMode(e.target.value)}>{allowed.map(m => <option key={m}>{m}</option>)}</select></label>
      <label>재개할 세션 ID(선택)<input value={resume} maxLength={200} onChange={e => setResume(e.target.value)} /></label>
      <p className="muted small">권한 모드는 호스트 상한({ceiling ?? '-'})을 넘을 수 없어요.</p>
      <div className="row"><button className="primary" disabled={busy}>만들기</button><button type="button" onClick={() => setOpen(false)}>취소</button></div>
    </form>
  );
}

function Conversation({ s, run, busy, can, forget }: { s: SessionState; run: Run; busy: Record<string, boolean>; can: (c: string) => boolean; forget: (k: string) => void }) {
  const v = s.view!;
  const [text, setText] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { if (stick.current) endRef.current?.scrollIntoView({ block: 'end' }); }, [s.items.length, s.items.at(-1)]);
  const key = `prompt:${v.sessionId}`;
  const running = v.status === 'running' || v.status === 'waiting_approval';
  const send = async (steer: boolean) => {
    const body = text.trim();
    if (!body) return;
    const k = steer ? `steer:${v.sessionId}` : key;
    const r = await run(k, steer ? 'session.steer' : 'session.prompt', { sessionId: v.sessionId, text: body }, { keepIdOnError: true });
    if (r) {
      setText('');
      if (steer && (r as { accepted?: boolean }).accepted === false) alert(`Steer를 보낼 수 없어요: ${(r as { reason?: string }).reason ?? ''}`);
    }
  };
  return (
    <div className="conversation">
      <div className="conv-head">
        <div>
          <strong>{v.title}</strong> <span className={`status ${v.status}`}>{STATUS_LABEL[v.status] ?? v.status}</span>
          <div className="muted small mono ellipsis">{v.cwd} · {v.model}</div>
        </div>
        <div className="row">
          {can('control') && <select value={v.permissionMode} aria-label="권한 모드" onChange={e => run(`mode:${v.sessionId}`, 'session.mode', { sessionId: v.sessionId, mode: e.target.value })}>
            {MODES.filter(m => RANK[m] <= (RANK[v.permissionMode] ?? 0) || m === v.permissionMode).map(m => <option key={m}>{m}</option>)}
          </select>}
          {can('control') && <button disabled={!running || busy[`int:${v.sessionId}`]} onClick={() => run(`int:${v.sessionId}`, 'session.interrupt', { sessionId: v.sessionId })}>중단</button>}
        </div>
      </div>
      {v.recoveryNote && <div className="banner warn">{v.recoveryNote}</div>}
      {s.lastPermission && <div className="muted small permline">최근 권한 판단: {s.lastPermission.tool} → <b>{s.lastPermission.decision}</b> ({s.lastPermission.engine}){s.lastPermission.reasons.length ? ` · ${s.lastPermission.reasons.join(', ')}` : ''}</div>}
      <div className="items" ref={scroller} onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        {s.items.map(i => {
          switch (i.type) {
            case 'user': return <div key={i.key} className="msg user"><div className="who">{i.source === 'remote' ? `원격 · ${i.by ?? ''}` : '터미널'}</div><pre>{i.text}</pre></div>;
            case 'assistant': return <div key={i.key} className="msg assistant"><pre>{i.text}</pre></div>;
            case 'tool': return (
              <details key={i.key} className={`tool ${i.result?.isError ? 'err' : ''}`}>
                <summary><b>{i.name}</b> <span className="mono">{i.summary}</span> {i.result ? (i.result.isError ? '· 실패' : '· 완료') : '· 실행 중'}</summary>
                {i.result && <pre className="mono">{i.result.preview}</pre>}
              </details>
            );
            case 'notice': return <div key={i.key} className={`notice ${i.tone}`}>{i.text}</div>;
            case 'turn_end': return <div key={i.key} className={`turnend ${i.ok ? 'ok' : 'bad'}`}>{i.text}</div>;
          }
        })}
        <div ref={endRef} />
      </div>
      <Queue s={s} run={run} canControl={can('control')} attached={v.kind === 'attached'} />
      {can('control') && (
        <form className="composer" onSubmit={e => { e.preventDefault(); void send(false); }}>
          <textarea value={text} maxLength={MAX_PROMPT_CHARS} rows={2} placeholder={running ? '대기열에 추가하거나 Steer로 현재 작업에 지시를 보낼 수 있어요' : '프롬프트 입력'}
            onChange={e => { setText(e.target.value); forget(key); forget(`steer:${v.sessionId}`); }}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(false); } }} />
          <div className="col">
            <button className="primary" disabled={!text.trim() || busy[key]}>{running ? '대기열' : '보내기'}</button>
            {running && <button type="button" disabled={!text.trim() || busy[`steer:${v.sessionId}`]} onClick={() => void send(true)}>Steer</button>}
          </div>
        </form>
      )}
    </div>
  );
}

function Queue({ s, run, canControl, attached }: { s: SessionState; run: Run; canControl: boolean; attached: boolean }) {
  const v = s.view!;
  if (!s.queue.length && !s.queuePaused) return null;
  const sid = v.sessionId;
  const editable = canControl && !attached;
  return (
    <details className="queue" open>
      <summary>대기열 {s.queue.length}개{s.queuePaused ? ' · 일시 정지' : ''}</summary>
      <ol>{s.queue.map((q, i) => (
        <li key={q.id}>
          <span className="ellipsis">{q.text}</span> <small className="muted">{q.source === 'remote' ? q.by : '터미널'}</small>
          {editable && <span className="row">
            <button disabled={i === 0} onClick={() => run(`qm:${q.id}`, 'session.queue.move', { sessionId: sid, entryId: q.id, index: i - 1 })} aria-label="위로">↑</button>
            <button disabled={i === s.queue.length - 1} onClick={() => run(`qm:${q.id}`, 'session.queue.move', { sessionId: sid, entryId: q.id, index: i + 1 })} aria-label="아래로">↓</button>
            <button onClick={() => run(`qr:${q.id}`, 'session.queue.remove', { sessionId: sid, entryId: q.id })}>삭제</button>
          </span>}
        </li>
      ))}</ol>
      {editable && <div className="row">
        {s.queuePaused
          ? <button onClick={() => run(`qp:${sid}`, 'session.queue.resume', { sessionId: sid })}>재개</button>
          : <button onClick={() => run(`qp:${sid}`, 'session.queue.pause', { sessionId: sid })}>일시 정지</button>}
        <button onClick={() => confirm('대기열을 모두 비울까요?') && run(`qc:${sid}`, 'session.queue.clear', { sessionId: sid })}>모두 비우기</button>
      </div>}
      {attached && <p className="muted small">터미널 세션의 대기열 편집은 터미널에서 해주세요.</p>}
    </details>
  );
}

function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.round((until - now) / 1000));
  return <span className={s < 60 ? 'bad' : 'muted'}>{s > 0 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} 남음` : '만료됨'}</span>;
}

function Approvals({ approvals, run, busy, canApprove }: { approvals: ApprovalView[]; run: Run; busy: Record<string, boolean>; canApprove: boolean }) {
  if (!approvals.length) return <div className="block"><h2>승인 요청</h2><p className="muted">대기 중인 승인 요청이 없어요.</p></div>;
  return (
    <div className="block">
      <h2>승인 요청 {approvals.length}</h2>
      {approvals.map(a => {
        const k = `approval:${a.approvalId}`;
        const respond = (decision: 'allow' | 'deny') => run(k, 'approval.respond', { sessionId: a.sessionId, approvalId: a.approvalId, nonce: a.nonce, decision }, { keepIdOnError: true });
        const expired = a.expiresAt <= Date.now();
        return (
          <div key={a.approvalId} className={`approval ${a.dangerous ? 'danger' : ''}`}>
            <div className="row between"><strong>{a.title}</strong><Countdown until={a.expiresAt} /></div>
            <div className="muted small">{a.toolName}{a.fromSubagent ? ' · 서브에이전트' : ''}{a.dangerous ? ' · 위험' : ''}{a.sensitive ? ' · 민감 경로' : ''}</div>
            <pre className="mono">{a.description}</pre>
            <div className="decision small">판단: <b>{a.decision.decision}</b> · 엔진 {a.decision.engine}{a.decision.rationale ? ` · ${a.decision.rationale}` : ''}</div>
            {a.reasons.length > 0 && <ul className="small">{a.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>}
            {canApprove
              ? <div className="row">
                <button className="primary" disabled={busy[k] || expired} onClick={() => { if (!a.dangerous || confirm('위험 작업으로 분류됐어요. 이번 한 번만 허용할까요?')) void respond('allow'); }}>이번만 허용</button>
                <button className="danger" disabled={busy[k] || expired} onClick={() => void respond('deny')}>거부</button>
              </div>
              : <p className="muted small">이 기기에는 승인 권한이 없어요.</p>}
            <p className="muted small">원격에서는 '항상 허용'을 할 수 없어요. 먼저 도착한 응답(터미널·원격)만 적용돼요.</p>
          </div>
        );
      })}
    </div>
  );
}

interface TaskRow { task_id: string; type?: string; owner?: string; description?: string; status?: string; background?: boolean; summary?: string }

function usePoll<T>(fn: () => Promise<T>, deps: unknown[], ms = 0) {
  const [data, setData] = useState<T>();
  const [err, setErr] = useState<string>();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    fn().then(d => { if (live) { setData(d); setErr(undefined); } }, e => { if (live) setErr(errText(e)); });
    const t = ms ? setInterval(() => setTick(x => x + 1), ms) : undefined;
    return () => { live = false; if (t) clearInterval(t); };
  }, [...deps, tick]);
  return { data, err, reload: () => setTick(x => x + 1) };
}

function Tasks({ client, sessionId, run, canControl, running }: { client: RemoteClient; sessionId: string; run: Run; canControl: boolean; running: number }) {
  const { data, err, reload } = usePoll(() => client.request<TaskRow[]>('session.tasks', { sessionId }), [client, sessionId, running], 5000);
  const [detail, setDetail] = useState<{ id: string; body: string }>();
  return (
    <div className="block">
      <div className="row between"><h2>서브에이전트 · 백그라운드 작업</h2><button onClick={reload}>새로고침</button></div>
      {err && <p className="error">{err}</p>}
      {data && !data.length && <p className="muted">작업이 없어요.</p>}
      <ul className="list">{data?.map(t => (
        <li key={t.task_id}>
          <div className="row between"><strong>{t.type === 'agent' ? '서브에이전트' : '백그라운드'}</strong><span className={`status ${t.status}`}>{t.status}</span></div>
          <div className="small">{t.description}</div>
          {t.summary && <div className="muted small">{t.summary}</div>}
          <div className="row">
            <button onClick={async () => {
              try { setDetail({ id: t.task_id, body: JSON.stringify(await client.request('session.task', { sessionId, taskId: t.task_id }), null, 2) }); } catch (e) { setDetail({ id: t.task_id, body: errText(e) }); }
            }}>결과 보기</button>
            {canControl && t.status === 'running' && <button className="danger" onClick={async () => { if (confirm('이 작업을 중지할까요?')) { await run(`task:${t.task_id}`, 'session.task.stop', { sessionId, taskId: t.task_id }); reload(); } }}>중지</button>}
          </div>
          {detail?.id === t.task_id && <pre className="mono scroll">{detail.body}</pre>}
        </li>
      ))}</ul>
    </div>
  );
}

function Cost({ client, sessionId, seq, auth }: { client: RemoteClient; sessionId: string; seq?: number; auth?: AuthStatusView }) {
  const { data, err } = usePoll(() => client.request<UsageView>('session.usage', { sessionId }), [client, sessionId, seq]);
  const pct = data && data.limitUsd > 0 ? Math.min(100, (data.sessionCostUsd / data.limitUsd) * 100) : 0;
  return (
    <div className="block">
      <h2>비용 · 예산</h2>
      {err && <p className="error">{err}</p>}
      {data && <>
        <div className="meter"><div style={{ width: `${pct}%` }} className={data.budgetExceeded ? 'bad' : pct > 80 ? 'warn' : ''} /></div>
        <p>{usd(data.sessionCostUsd)} / {data.limitUsd > 0 ? usd(data.limitUsd) : '한도 없음'} {data.limitUsd > 0 && <span className="muted">(남은 금액 {usd(data.remainingUsd)})</span>}</p>
        {data.budgetExceeded && <p className="error">예산 한도에 도달해 대기열이 멈췄어요. 한도 변경은 호스트에서만 할 수 있어요.</p>}
        {data.usageIncomplete && <p className="muted small">일부 사용량이 집계되지 않아 실제 비용과 다를 수 있어요(추정치).</p>}
        <table className="small"><tbody>
          <tr><th>턴</th><td>{data.turns}</td></tr>
          <tr><th>입력 토큰</th><td>{data.tokens.input.toLocaleString()}</td></tr>
          <tr><th>출력 토큰</th><td>{data.tokens.output.toLocaleString()}</td></tr>
          <tr><th>캐시 읽기/쓰기</th><td>{data.tokens.cacheRead.toLocaleString()} / {data.tokens.cacheWrite.toLocaleString()}</td></tr>
        </tbody></table>
        {Object.keys(data.byModel).length > 0 && <table className="small"><thead><tr><th>모델</th><th>입력</th><th>출력</th><th>비용</th></tr></thead><tbody>
          {Object.entries(data.byModel).map(([m, u]) => <tr key={m}><td className="mono">{m}</td><td>{u.inputTokens.toLocaleString()}</td><td>{u.outputTokens.toLocaleString()}</td><td>{usd(u.costUsd)}</td></tr>)}
        </tbody></table>}
      </>}
      {auth && <><h2>호스트 인증</h2><p><AuthBadge auth={auth} /></p>{auth.detail && <p className="muted small">{auth.detail}</p>}<p className="muted small">확인 {timeAgo(auth.checkedAt)} · 인증 정보는 호스트에만 있고 원격·Relay로 전달되지 않아요.</p></>}
    </div>
  );
}

interface TurnSummaryView { turnNumber: number; commands: { command: string; status: string; exitCode?: number; output?: string }[]; changedFiles: string[]; patch?: string; limited?: boolean }

function DiffText({ text }: { text: string }) {
  return <pre className="mono diff scroll">{text.split('\n').map((l, i) => <span key={i} className={l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}>{l}{'\n'}</span>)}</pre>;
}

function Diff({ client, sessionId, seq }: { client: RemoteClient; sessionId: string; seq?: number }) {
  const [tab, setTab] = useState<'turns' | 'worktree'>('turns');
  const turns = usePoll(() => client.request<TurnSummaryView[]>('session.turns', { sessionId }), [client, sessionId, seq]);
  const [diff, setDiff] = useState<{ text: string; truncated: boolean }>();
  const [err, setErr] = useState<string>();
  useEffect(() => {
    if (tab !== 'worktree') return;
    client.request<{ text: string; truncated: boolean }>('session.diff', { sessionId }).then(setDiff, e => setErr(errText(e)));
  }, [tab, client, sessionId]);
  return (
    <div className="block">
      <div className="row"><button className={tab === 'turns' ? 'on' : ''} onClick={() => setTab('turns')}>턴별 결과</button><button className={tab === 'worktree' ? 'on' : ''} onClick={() => setTab('worktree')}>현재 Git diff</button></div>
      {tab === 'turns' && <>
        {turns.err && <p className="error">{turns.err}</p>}
        {turns.data && !turns.data.length && <p className="muted">기록된 턴이 없어요.</p>}
        {[...(turns.data ?? [])].reverse().map(t => (
          <details key={t.turnNumber} className="turn">
            <summary>턴 {t.turnNumber} · 명령 {t.commands.length} · 변경 파일 {t.changedFiles.length}{t.limited ? ' · 일부 생략' : ''}</summary>
            {t.commands.map((c, i) => <div key={i} className={`cmd ${c.status}`}>
              <div className="mono">$ {c.command} <small>{c.status === 'success' ? '성공' : c.status === 'failure' ? `실패${c.exitCode !== undefined ? ` (${c.exitCode})` : ''}` : '확인 불가'}</small></div>
              {c.output && <pre className="mono scroll">{c.output}</pre>}
            </div>)}
            {t.changedFiles.length > 0 && <ul className="small mono">{t.changedFiles.map(f => <li key={f}>{f}</li>)}</ul>}
            {t.patch && <DiffText text={t.patch} />}
          </details>
        ))}
      </>}
      {tab === 'worktree' && <>
        {err && <p className="error">{err}</p>}
        {diff && (diff.text ? <DiffText text={diff.text} /> : <p className="muted">변경 사항이 없어요.</p>)}
        {diff?.truncated && <p className="muted small">diff가 커서 일부만 표시했어요.</p>}
      </>}
    </div>
  );
}

interface DeviceRow { deviceId: string; name: string; fingerprint: string; grant: { capabilities: string[]; sessions: '*' | string[] }; pairedAt: number; lastSeenAt?: number; revokedAt?: number; current: boolean }

function HostPanel({ info, creds, client, run, isAdmin, onForget, conn, nsLogin, report }: { info?: HostInfoView; creds: DeviceCredentials; client?: RemoteClient; run: Run; isAdmin: boolean; onForget: () => void; conn: ClientState; nsLogin: boolean; report: (m: string) => void }) {
  const devices = usePoll(async () => (isAdmin && client && conn === 'online' ? client.request<DeviceRow[]>('devices.list', {}) : []), [client, isAdmin, conn]);
  const [audit, setAudit] = useState<string>();
  return (
    <div className="block">
      <h2>연결</h2>
      <table className="small"><tbody>
        <tr><th>호스트</th><td>{creds.hostName}</td></tr>
        <tr><th>호스트 지문</th><td className="mono">{creds.hostFingerprint}</td></tr>
        <tr><th>Relay</th><td className="mono">{creds.relayUrl}</td></tr>
        <tr><th>상태</th><td>{CONN_LABEL[conn]}</td></tr>
        {info && <tr><th>프로토콜</th><td>v{info.protocol} · cvp {info.version}</td></tr>}
        {info && <tr><th>이 기기</th><td>{info.device.name} · {info.device.capabilities.join(', ')} · 세션 {info.device.sessions === '*' ? '전체' : info.device.sessions.length}</td></tr>}
      </tbody></table>
      <p className="muted small">메시지는 이 기기와 호스트 사이에서 종단간 암호화돼요. Relay는 내용을 볼 수 없어요.</p>
      <button className="danger" onClick={() => { if (confirm('이 브라우저에서 호스트 정보를 지울까요? 호스트 쪽 기기 등록은 호스트에서 해제하세요.')) onForget(); }}>이 브라우저에서 호스트 지우기</button>
      {nsLogin && <button onClick={async () => { if (confirm('이 브라우저의 NS Account 로그인을 해제할까요? 지금 연결은 유지되고, 다시 연결할 때 로그인이 필요해요.')) { await logout(); report('NS Account 로그인을 해제했어요.'); } }}>NS Account 로그아웃</button>}
      {isAdmin && <>
        <h2>기기 관리</h2>
        {devices.err && <p className="error">{devices.err}</p>}
        <ul className="list">{devices.data?.map(d => (
          <li key={d.deviceId}>
            <div className="row between"><strong>{d.name}{d.current ? ' (이 기기)' : ''}</strong>{d.revokedAt ? <span className="bad small">해제됨</span> : null}</div>
            <div className="muted small mono">{d.fingerprint}</div>
            <div className="muted small">{d.grant.capabilities.join(', ')} · 최근 {timeAgo(d.lastSeenAt)}</div>
            {!d.revokedAt && <button className="danger" onClick={async () => { if (confirm(`${d.name} 기기의 접근을 해제할까요?`)) { await run(`rev:${d.deviceId}`, 'devices.revoke', { deviceId: d.deviceId }); devices.reload(); } }}>접근 해제</button>}
          </li>
        ))}</ul>
        <button onClick={async () => { try { setAudit(JSON.stringify(await client?.request('audit.tail', { limit: 100 }), null, 2)); } catch (e) { setAudit(errText(e)); } }}>감사 로그 보기</button>
        {audit && <pre className="mono scroll">{audit}</pre>}
      </>}
      {!isAdmin && <p className="muted small">기기 목록과 감사 로그는 관리 권한이 있는 기기 또는 호스트 터미널(<code>cvp remote devices</code>)에서 볼 수 있어요.</p>}
    </div>
  );
}

