import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Outliner, { OutlineDataProvider } from '../../../src/Outliner.jsx';
import { addMemoUnderDate } from '../../../src/lib/outline.js';
import { sessions, supabase, connection } from './session-client.js';
import { sessionDocument } from './session-document.js';
import { loroSupabaseTransport } from './loro-supabase-transport.js';
import { exclusiveDocument } from './exclusive-document.js';
import { prepareCutover, fetchCutoverRoute, retryCutover } from './cutover-startup.js';
import { outlineBackup } from './outline-backup.js';
import { restoreOutlineBackup } from './restore-outline-backup.js';
import { markBoot } from '../../../src/lib/boot-timing.js';

const notReady = async () => ({ ok: false, why: 'この検証画面では旧同期の置換操作は使いません' });

// 製品の編集画面は再利用し、旧同期Providerを同時に起動しない。旧ローカル保存名にも書かない。
export function ProductOutline({ children, tools = true }) {
  const session = useSyncExternalStore(sessions.subscribe, sessions.snapshot), ownerId = session?.user?.id;
  const [current, setCurrent] = useState(null), [error, setError] = useState('');
  const [backupState, setBackupState] = useState(null);
  const [recovery, setRecovery] = useState(null), [recoveryNote, setRecoveryNote] = useState(null);
  // AuthGateのログイン通知が先に届くことがある。未確定の所有者同士を一致と扱わない。
  const generation = ownerId && recovery?.ownerId === ownerId ? recovery.id : null;
  const engineRef = useRef(null);
  const [view, setView] = useState(() => {
    const defaults = { fontSize: 14, align: 'left', typewriter: false, immersive: false, anchor: 0.6 };
    try { return { ...defaults, ...JSON.parse(localStorage.getItem('taskspace-outline-view') || '{}') }; } catch { return defaults; }
  });
  useEffect(() => { try { localStorage.setItem('taskspace-outline-view', JSON.stringify(view)); } catch { /* 表示設定の保存失敗で本文入力を止めない。 */ } }, [view]);
  // Appは木を購読しない。メモ追加の時点で稼働中の文書を読み、同じ変更経路へ一度だけ渡す。
  const api = useMemo(() => ({ addMemo(date, text, image) {
    const engine = engineRef.current;
    if (!engine || sessions.snapshot()?.user?.id !== ownerId) return null;
    let result;
    engine.changeOutline((nodes) => { result = addMemoUnderDate(nodes, date, text, image); return result.nodes; });
    return result;
  } }), [ownerId]);
  useEffect(() => {
    if (!ownerId) return;
    const opening = typeof performance !== 'undefined' ? performance.now() : Date.now();
    markBoot('文書を開き始めた', 0);
    let live = true, engine, backup, recovered;
    const publish = () => { if (live && engine) setCurrent({ ownerId, generation, engine, backup, nodes: engine.outline(), queued: engine.queued(), ...engine.connectionState() }); };
    const refreshSession = () => sessions.token(ownerId, { refresh: true });
    const transport = loroSupabaseTransport(supabase, { refreshSession });
    const record = sessionDocument({ sessions, ownerId, docId: connection.docId, transport,
      createDocument: (options) => exclusiveDocument({ ...options, legacyLease: connection.cutover,
        beforeOpen: async () => {
          const activeOwner = () => options.signal.aborted ? null : sessions.snapshot()?.user?.id;
          if (connection.cutover) await retryCutover(() => prepareCutover({ ...options, ownerId, activeOwner,
            route: (signal) => fetchCutoverRoute(supabase, signal, refreshSession) }), options.signal);
          if (recovery?.ownerId === ownerId) {
            try { recovered = await restoreOutlineBackup({ ...options, ownerId, activeOwner, source: recovery.source }); }
            catch (value) {
              // 復元取引の中止で元の保存は残る。元の文書を開き直し、結果は復元操作の中へだけ出す。
              if (live) setRecoveryNote({ ownerId, text: `復元できませんでした：${value.message}` });
            }
          }
        } }),
      onChange: publish, onError: (value) => { if (live) setError(value.message); },
    });
    record.ready.then((value) => {
      markBoot('文書が開いた', (typeof performance !== 'undefined' ? performance.now() : Date.now()) - opening);
      engine = value;
      if (live) {
        backup = outlineBackup({ engine, ownerId, docId: connection.docId, activeOwner: () => live ? sessions.snapshot()?.user?.id : null,
          onState: (state) => { if (live) setBackupState({ ...state, engine }); } });
        engineRef.current = engine; backup.start();
        if (connection.mode !== 'production') window.lab = engine;
        publish();
        if (recovered) setRecoveryNote({ ownerId, text: recovered.applied ? '控えとこの端末の内容を合わせました' : 'この控えは復元済みです' });
      }
    }).catch((value) => { if (live) setError(value.message); });
    return () => { live = false; if (engineRef.current === engine) engineRef.current = null; backup?.dispose(); delete window.lab; record.dispose().catch(() => {}); };
  }, [ownerId, recovery, generation]);
  const active = ownerId && current?.ownerId === ownerId && current.generation === generation ? current : null;
  // 文書が開くまで待つのは、アウトラインの枠だけでよい。
  // ここで children ごと止めると、タスク側まで開くまで出てこない
  // （実機で、ログインから最初の描画まで83秒空いていた）。
  if (!active) {
    const notice = <p data-outline-connecting style={tools ? undefined : { display: 'none' }}>保存済みのアウトラインを開いています…<span data-error>{error}</span></p>;
    if (tools) return notice;
    const waiting = {
      nodes: [], patchNode: () => {}, setNodes: () => {}, view, setView: (patch) => setView((before) => ({ ...before, ...patch })),
      owner: 'active', link: 'waking', contentReady: false, syncStatus: 'checking', syncedAt: null,
      localSave: { status: error ? 'error' : 'saved', busy: false, large: false, hidden: true },
      syncNote: '', historyNote: '', dismissHistoryNote() {}, dismissSync() {}, dismissLocalInfo() {},
      undo: () => {}, redo: () => {}, canUndo: false, canRedo: false,
      retryLocalSave: () => {}, refresh: () => {},
      resetSync: notReady, pullRemote: notReady, clearRemote: notReady, legacySyncControls: false,
      backupState: { status: 'idle' }, createBackup: () => {}, getLocalCheckpoint: () => null,
    };
    return <OutlineDataProvider value={waiting} api={api}>{notice}{children}</OutlineDataProvider>;
  }
  const engine = active.engine;
  async function recover(file) {
    if (!file) return;
    try {
      const source = await file.text();
      if (sessions.snapshot()?.user?.id !== ownerId) return;
      // 保存できていない入力がある画面は閉じない。復元前の控えをDBだけから採ると、その入力を失う。
      await engine.localBarrier();
      if (sessions.snapshot()?.user?.id !== ownerId) return;
      setRecoveryNote({ ownerId, text: '控えを確認しています…' }); setRecovery({ ownerId, source, id: crypto.randomUUID() });
    } catch (value) { if (sessions.snapshot()?.user?.id === ownerId) setRecoveryNote({ ownerId, text: `復元を始められませんでした：${value.message}` }); }
  }
  const unsupported = notReady;
  // 既存の接続ランプが認識する値へ渡す。未知の値は正常時でも警告の三角になってしまう。
  const value = { nodes: active.nodes, patchNode: (id, patch) => engine.patchOutline(id, patch), setNodes: (makeNext) => engine.changeOutline(makeNext), view, setView: (patch) => setView((before) => ({ ...before, ...patch })),
    owner: 'active', link: active.connected ? 'live' : 'waking', contentReady: active.ready, syncStatus: active.queued ? 'waiting' : active.connected ? 'synced' : 'checking', syncedAt: null,
    localSave: { status: error ? 'error' : 'saved', busy: false, large: false, hidden: true },
    syncNote: '', historyNote: '', dismissHistoryNote() {}, dismissSync() {}, dismissLocalInfo() {},
    undo: () => engine.undo(), redo: () => engine.redo(), canUndo: engine.canUndo(), canRedo: engine.canRedo(),
    retryLocalSave: () => engine.localBarrier(), refresh: () => engine.connect(),
    resetSync: unsupported, pullRemote: unsupported, clearRemote: unsupported, legacySyncControls: false,
    backupState: backupState?.engine === engine ? backupState : { status: 'idle' }, createBackup: () => active.backup.run(), getLocalCheckpoint: () => null,
  };
  if (!tools) return <OutlineDataProvider value={value} api={api}>{children}</OutlineDataProvider>;
  return <main data-product-outline style={{ background: '#181818', color: '#ddd', minHeight: '100vh', padding: 16 }}>
    <button data-session-signout onClick={() => supabase.auth.signOut({ scope: 'local' })}>ログアウト</button>
    <details data-outline-recovery>
      <summary>控えからアウトラインを復元</summary>
      <p>いまある内容も残して、選んだ控えと合わせます。</p>
      <input data-outline-recovery-file type="file" accept=".json,application/json" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; recover(file); }} />
      <p data-outline-recovery-state role="status">{recoveryNote?.ownerId === ownerId ? recoveryNote.text : ''}</p>
    </details>
    <p data-error>{error}</p><OutlineDataProvider value={value} api={api}><Outliner /></OutlineDataProvider>
  </main>;
}
