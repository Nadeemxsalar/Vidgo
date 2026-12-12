import { useState, useEffect, useMemo, useRef, useCallback, memo, lazy, Suspense, useSyncExternalStore } from 'react';
import axios from 'axios';
import './App.css';

// Lazy-loaded chunks: only downloaded by browser when actually opened/used
const YouTubeSearch = lazy(() => import('./components/YouTubeSearch'));
const PlaylistPanel = lazy(() => import('./components/PlaylistPanel'));
const SettingsModal = lazy(() => import('./components/SettingsModal'));

// vite dev server  -> backend on port 5000 of the same machine
// production build -> same address the page was opened from
const API = import.meta.env.VITE_API_URL ?? (import.meta.env.DEV ? `http://${window.location.hostname}:5000` : '');
axios.defaults.timeout = 60000;

const FORMATS = [['mp4', 'Video'], ['mp3', 'MP3'], ['m4a', 'M4A']];
const DEFAULT_RES = [2160, 1440, 1080, 720, 480, 360, 240, 144];
const TAG = { 2160: '4K', 1440: '2K', 1080: 'Full HD', 720: 'HD' };
const VID = /(?:v=|youtu\.be\/|shorts\/|live\/|embed\/)([\w-]{11})/;
const LST = /[?&]list=((?:PL|UU|OL|FL|LL|WL|VL)[\w-]{8,62})/;

const SOCIAL_PLATFORMS = [
  ['instagram', /https?:\/\/(?:www\.|m\.)?(?:instagram\.com|instagr\.am)\/(?:reel|reels|p|tv|stories|share)\/[\w.-]+(?:\/[\w.-]+)*/i, 'Instagram'],
  ['facebook', /https?:\/\/(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.watch)\/\S+/i, 'Facebook'],
  ['twitter', /https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/\S+\/status\/\d+/i, 'X / Twitter'],
];

const quickHash = (s) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
};

const parseSocial = (u) => {
  for (const [key, re, label] of SOCIAL_PLATFORMS) {
    if (re.test(u)) return { key, label, id: `${key}_${quickHash(u)}` };
  }
  return null;
};

const parse = (u) => {
  const vid = u.match(VID)?.[1];
  const list = u.match(LST)?.[1];
  if (vid || list) return { vid, list, social: null };
  return { vid: null, list: null, social: parseSocial(u) };
};

const IDLE_PROG = Object.freeze({
  seq: 0, percent: 0, status: '', detail: '', stage: '', speed: '', speed_bps: 0, eta: '',
  label: '', mb_done: null, mb_total: null, state: '', ahead: 0, qi: 0, qn: 0,
  speeds: [], peak_bps: 0,
});
const STEPS = [
  ['connect', 'Connect'],
  ['download', 'Download'],
  ['merge', 'Process'],
  ['save', 'Save'],
];

const stageRank = (stage, state) => {
  if (state === 'delivered' || stage === 'done') return 4;
  if (state === 'sending' || state === 'ready' || stage === 'save' || stage === 'ready') return 3;
  if (stage === 'merge') return 2;
  if (stage === 'video' || stage === 'audio') return 1;
  return 0;
};

const fmtPeak = (bps) => {
  if (!bps || bps <= 0) return '';
  if (bps >= 1048576) return `${(bps / 1048576).toFixed(1)} MB/s`;
  return `${Math.round(bps / 1024)} KB/s`;
};

const fmtMb = (mb, exact) => (mb == null ? null : `${exact ? '' : '~'}${mb} MB`);

const fmtSec = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
};

const saveBlobFile = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
};

const readBlobError = async (err, fallback) => {
  try {
    const data = err?.response?.data;
    if (data instanceof Blob) {
      const txt = await data.text();
      const parsed = JSON.parse(txt);
      if (parsed?.message) return parsed.message;
    } else if (data?.message) {
      return data.message;
    }
  } catch { /* ignore parse errors */ }
  return fallback;
};

// Isolated progress store so high-frequency SSE ticks NEVER re-render App, Search, or Playlists
const progStore = (() => {
  let snap = IDLE_PROG;
  const subs = new Set();
  return {
    get: () => snap,
    set: (next) => {
      const merged = typeof next === 'function' ? next(snap) : { ...IDLE_PROG, ...next };
      const prevSpeeds = next.resetSpeeds ? [] : snap.speeds;
      let speeds = prevSpeeds;
      let peak_bps = next.resetSpeeds ? 0 : snap.peak_bps;
      const bps = Number(merged.speed_bps || 0);
      if (bps > 0) {
        speeds = [...prevSpeeds.slice(-27), bps];
        if (bps > peak_bps) peak_bps = bps;
      }
      snap = { ...merged, speeds, peak_bps };
      subs.forEach((fn) => fn());
    },
    reset: () => {
      snap = IDLE_PROG;
      subs.forEach((fn) => fn());
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const SAVED = load('vidgo_prefs', {});
const cancelErr = () => Object.assign(new Error('cancelled'), { cancelled: true });
const toSec = (s) => {
  if (!s) return null;
  const p = String(s).trim().split(':').map(Number);
  return p.some(isNaN) || p.length > 3 ? null : p.reduce((a, b) => a * 60 + b, 0);
};
const niceDate = (s) => s ? new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const views = (n) => n ? new Intl.NumberFormat('en', { notation: 'compact' }).format(n) + ' views' : '';
const langName = (c) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(c) || c; } catch { return c; } };

const chime = () => {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.setValueAtTime(660, ctx.currentTime);
    o.frequency.exponentialRampToValueAtTime(990, ctx.currentTime + 0.18);
    g.gain.setValueAtTime(0.12, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.7);
    o.start(); o.stop(ctx.currentTime + 0.7);
  } catch { /* audio not allowed */ }
};

const Svg = ({ d, size = 20 }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const IC = {
  sliders: 'M4 6h9m4 0h3M4 12h3m4 0h9M4 18h11m4 0h1M13 4v4M7 10v4M15 16v4',
  check: 'M5 13l4 4L19 7',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7l1-8z',
  clock: 'M12 7v5l3 2M12 21a9 9 0 100-18 9 9 0 000 18z',
  harddrive: 'M4 15h16M5 11l1.5-5h11L19 11v6a2 2 0 01-2 2H7a2 2 0 01-2-2v-6z',
  img: 'M4 6a2 2 0 012-2h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V6zm0 10l5-5 4 4 3-3 4 4M9 9h.01',
  shield: 'M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z',
  search: 'M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z',
  sub: 'M4 6h16a2 2 0 012 2v8a2 2 0 01-2 2H4a2 2 0 01-2-2V8a2 2 0 012-2zm4 7h4m4 0h2m-10 3h6',
  x: 'M6 18L18 6M6 6l12 12',
  clip: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 012-2h2a2 2 0 012 2M9 5a2 2 0 002 2h2a2 2 0 002-2',
  link: 'M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  globe: 'M12 2a10 10 0 100 20 10 10 0 000-20zm-9.5 10h19M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z',
  volume: 'M11 5L6 9H2v6h4l5 4V5zm4.54 3.46a5 5 0 010 7.07m2.83-9.9a9 9 0 010 12.73',
  bookmark: 'M6 3h12a1 1 0 011 1v17l-7-4-7 4V4a1 1 0 011-1z',
  music: 'M9 18V5l12-2v13M9 18a3 3 0 11-6 0 3 3 0 016 0zm12-2a3 3 0 11-6 0 3 3 0 016 0z',
  film: 'M4 5h16a1 1 0 011 1v12a1 1 0 01-1 1H4a1 1 0 01-1-1V6a1 1 0 011-1zm4 0v14m8-14v14M3 9h5m8 0h5M3 15h5m8 0h5',
  smartphone: 'M7 2h10a2 2 0 012 2v16a2 2 0 01-2 2H7a2 2 0 01-2-2V4a2 2 0 012-2zm5 16h.01',
  play: 'M8 5v14l11-7z',
};

const Sparkline = memo(function Sparkline({ data }) {
  if (!data || data.length < 2) return null;
  const max = Math.max(...data, 1);
  const w = 136, h = 28;
  const step = w / (data.length - 1);
  const pts = data.map((v, i) => `${(i * step).toFixed(1)},${(h - 3 - (v / max) * (h - 6)).toFixed(1)}`);
  const line = `M${pts.join(' L')}`;
  const area = `${line} L${w},${h} L0,${h} Z`;
  return (
    <svg className="sparkline" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
      <defs>
        <linearGradient id="spkGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent2)" stopOpacity="0.45" />
          <stop offset="100%" stopColor="var(--accent2)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill="url(#spkGrad)" />
      <path d={line} fill="none" stroke="var(--accent2)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
});

const LiveProgress = memo(function LiveProgress({ active }) {
  const p = useSyncExternalStore(progStore.subscribe, progStore.get);
  const pct = Math.max(0, Math.min(100, Math.round(p.percent || 0)));

  useEffect(() => {
    document.title = active ? `${pct}% | Vidgo` : 'Vidgo';
  }, [active, pct]);

  if (!active) return null;

  const rank = stageRank(p.stage, p.state);
  const overall = p.qn > 1 ? Math.min(100, ((Math.max(1, p.qi) - 1 + pct / 100) / p.qn) * 100) : pct;
  const isBusyStage = p.state === 'queued' || p.stage === 'merge' || p.stage === 'connect';
  const mbText = p.mb_done != null && (p.state === 'running' || p.state === 'sending')
    ? `${p.mb_done}${p.mb_total ? ` / ${p.mb_total}` : ''} MB`
    : '';
  const statusLine = p.state === 'queued'
    ? `Waiting in queue${p.ahead ? ` (${p.ahead} ahead)` : ''}`
    : (p.status || 'Connecting...');
  const peakText = fmtPeak(p.peak_bps);

  return (
    <div className="dock-prog">
      <div className="prog-head">
        <div className="prog-title">
          <span className={`live-dot${p.state === 'queued' ? ' wait' : ''}`} aria-hidden="true" />
          <div className="prog-text">
            <b>{statusLine}</b>
            <span className="prog-sub">
              {[p.label, p.detail].filter(Boolean).join(' · ') || 'Synced live'}
            </span>
          </div>
        </div>
        <div className="prog-right">
          <Sparkline data={p.speeds} />
          <div className="prog-pct" aria-live="polite">
            <span>{pct}</span><small>%</small>
          </div>
        </div>
      </div>

      <div className={`neo-track${isBusyStage ? ' shimmer' : ''}`} role="progressbar" aria-valuenow={pct} aria-valuemin="0" aria-valuemax="100">
        <div className="neo-fill" style={{ transform: `scaleX(${Math.max(pct, 2) / 100})` }} />
        <div className="neo-glow" style={{ left: `${Math.max(2, pct)}%` }} />
      </div>

      <div className="stepper" aria-hidden="true">
        {STEPS.map(([key, name], idx) => {
          const doneStep = idx < rank;
          const curStep = idx === rank;
          return (
            <div key={key} className={`step${doneStep ? ' done' : curStep ? ' cur' : ''}`}>
              <span className="step-dot">
                {doneStep ? <Svg d={IC.check} size={11} /> : idx + 1}
              </span>
              <span className="step-name">{name}</span>
            </div>
          );
        })}
      </div>

      <div className="stats-bar">
        {p.speed && (
          <span className="stat-pill accent"><Svg d={IC.bolt} size={13} />{p.speed}</span>
        )}
        {mbText && (
          <span className="stat-pill"><Svg d={IC.harddrive} size={13} />{mbText}</span>
        )}
        {p.eta && (
          <span className="stat-pill"><Svg d={IC.clock} size={13} />{p.eta} left</span>
        )}
        {peakText && !p.speed && p.stage === 'merge' && (
          <span className="stat-pill muted">Peak {peakText} · FFmpeg processing</span>
        )}
        {!mbText && !p.speed && !p.eta && !(peakText && p.stage === 'merge') && (
          <span className="stat-pill muted">
            {p.stage === 'merge' ? 'FFmpeg fast-muxing on server' : p.stage === 'save' ? 'Sending file to browser' : 'Real-time sync active'}
          </span>
        )}
      </div>

      {p.qn > 1 && (
        <div className="batch-bar">
          <div className="batch-meta">
            <span>Batch progress</span>
            <span>{p.qi} / {p.qn} ({Math.round(overall)}%)</span>
          </div>
          <div className="overall" aria-hidden="true">
            <i style={{ transform: `scaleX(${overall / 100})` }} />
          </div>
        </div>
      )}
    </div>
  );
});

export default function App() {
  const [text, setText] = useState('');
  const [format, setFormat] = useState(SAVED.format || 'mp4');
  const [quality, setQuality] = useState('1080');
  const [abr, setAbr] = useState(SAVED.abr || '192');
  const [limit, setLimit] = useState(SAVED.limit || '0');
  const [cover, setCover] = useState(SAVED.cover ?? true);
  const [notify, setNotify] = useState(SAVED.notify ?? false);
  const [turbo, setTurbo] = useState(SAVED.turbo ?? true);
  const [sponsorblock, setSponsorblock] = useState(SAVED.sponsorblock ?? false);
  const [fetchList, setFetchList] = useState(false);
  const [sub, setSub] = useState('');
  const [audioLang, setAudioLang] = useState('');
  const [subBusy, setSubBusy] = useState(false);
  const [thumbBusy, setThumbBusy] = useState(false);
  const [clip, setClip] = useState(false);
  const [preset, setPreset] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [quickInfo, setQuickInfo] = useState(null);
  const [info, setInfo] = useState(null);
  const [infoBusy, setInfoBusy] = useState(false);
  const [exactBusy, setExactBusy] = useState(false);
  const [pl, setPl] = useState(null);
  const [scope, setScope] = useState('video');
  const [picked, setPicked] = useState(() => new Set());
  const [rows, setRows] = useState({});
  const [failed, setFailed] = useState([]);
  const [pending, setPending] = useState([]);
  const [server, setServer] = useState({ up: null });
  const [phase, setPhase] = useState('idle');
  const [msg, setMsg] = useState(null);
  const [history, setHistory] = useState(() => load('vidgo_history', []));
  const [theme, setTheme] = useState(() => load('vidgo_theme', 'light'));
  const [thumbBroken, setThumbBroken] = useState(false);
  const [playing, setPlaying] = useState(false);

  // Lazy Modal & YouTube Search States
  const [settingsTab, setSettingsTab] = useState(null);
  const [ytFull, setYtFull] = useState(false);
  const [fsQuery, setFsQuery] = useState('');
  const [searchDismissed, setSearchDismissed] = useState(false);
  const [fetchTick, setFetchTick] = useState(0);

  const inputRef = useRef(null);
  const cur = useRef({ ac: null, es: null, jid: null });
  const pickedSearchRef = useRef(null);
  const stop = useRef(false);
  const lock = useRef(null);
  const done = useRef(new Set(load('vidgo_done', [])));
  const busy = phase === 'processing';

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('vidgo_theme', JSON.stringify(theme));
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', theme === 'dark' ? '#070914' : '#e8ecff');
  }, [theme]);
  useEffect(() => { localStorage.setItem('vidgo_history', JSON.stringify(history)); }, [history]);
  useEffect(() => {
    localStorage.setItem('vidgo_prefs', JSON.stringify({ format, abr, limit, cover, notify, turbo, sponsorblock }));
  }, [format, abr, limit, cover, notify, turbo, sponsorblock]);

  // PWA Service Worker + Direct "Share to Vidgo" Link Receiver
  useEffect(() => {
    if ('serviceWorker' in navigator && !import.meta.env.DEV) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    try {
      const sp = new URLSearchParams(window.location.search);
      const raw = [sp.get('url'), sp.get('text'), sp.get('title')].filter(Boolean).join(' ').trim();
      if (raw) {
        const matchUrl = raw.match(/https?:\/\/\S+/i)?.[0] || raw;
        setText(matchUrl);
        setSearchDismissed(false);
        window.history.replaceState({}, '', window.location.pathname);
      }
    } catch { /* ignore */ }
  }, []);

  // Press '/' anywhere on desktop to jump straight to the smart search/link box
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      if (settingsTab || ytFull || busy) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      inputRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [settingsTab, ytFull, busy]);

  useEffect(() => {
    if (!busy) return undefined;
    const get = async () => { try { lock.current = await navigator.wakeLock?.request('screen'); } catch { /* unsupported */ } };
    get();
    const onVis = () => document.visibilityState === 'visible' && get();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      lock.current?.release?.().catch(() => {});
      lock.current = null;
    };
  }, [busy]);

  useEffect(() => {
    let dead = false;
    (async () => {
      for (let n = 0; n < 30 && !dead; n++) {
        try {
          const { data } = await axios.get(`${API}/api/health`, { timeout: 15000 });
          if (!dead) setServer({ ...data, up: true });
          return;
        } catch {
          if (!dead) setServer((s) => ({ ...s, up: false }));
          await sleep(3000);
        }
      }
    })();
    return () => { dead = true; };
  }, []);

  // Smart Input Detection: separates YouTube & Social URLs from search queries
  const mediaLinks = useMemo(() => {
    const tokens = text.split(/\s+/).filter(Boolean);
    return tokens.filter((u) => {
      const p = parse(u);
      return Boolean(p.vid || p.list || p.social);
    });
  }, [text]);

  const multi = mediaLinks.length > 1;
  const single = mediaLinks.length === 1 ? mediaLinks[0] : '';
  const singleParsed = useMemo(() => (single ? parse(single) : { vid: null, list: null, social: null }), [single]);
  const isSocial = Boolean(singleParsed.social);
  const hasUrl = /^https?:\/\//i.test(text.trim()) || mediaLinks.length > 0;

  const isSearchText = useMemo(() => {
    const t = text.trim();
    return t.length >= 2 && mediaLinks.length === 0 && !/^https?:\/\//i.test(t) && !t.includes('\n');
  }, [text, mediaLinks]);

  const showInlineSearch = isSearchText && !searchDismissed && !ytFull && !busy;
  const maxH = server.max_height || 2160;

  // Dynamic Smart Mode indicator for the input bar
  const inputMode = useMemo(() => {
    if (multi) return { key: 'multi', icon: IC.list, label: `${mediaLinks.length} links` };
    if (single) {
      const { vid, list, social } = singleParsed;
      if (social) return { key: 'social', icon: IC.globe, label: social.label };
      if (list && (fetchList || !vid)) return { key: 'playlist', icon: IC.list, label: 'Playlist' };
      return { key: 'link', icon: IC.link, label: 'YouTube' };
    }
    if (isSearchText) return { key: 'search', icon: IC.search, label: 'YouTube Search' };
    return { key: 'idle', icon: IC.search, label: '' };
  }, [multi, mediaLinks.length, single, singleParsed, fetchList, isSearchText]);

  // 2-Stage Ultra-Fast Exact Fetch for YouTube + Isolated Social Route for IG/FB/X
  useEffect(() => {
    setInfo(null); setPl(null); setSub(''); setAudioLang(''); setPreset(''); setThumbBroken(false); setPlaying(false);
    setScope('video'); setRows({}); setFailed([]); setPending([]);
    setExactBusy(false);
    const { vid, list, social } = parse(single);
    if (!vid && !list && !social) {
      setQuickInfo(null);
      setInfoBusy(false);
      setPhase((p) => (p === 'fetching' ? 'idle' : p));
      return undefined;
    }

    let dead = false;
    let gotInfo = false;
    let exactStarted = false;
    const ac = new AbortController();
    const doList = !social && list && (fetchList || !vid);
    const doVid = Boolean(social || (vid && (!fetchList || !list)));

    setMsg(null);
    const fromSearch = !social && pickedSearchRef.current && pickedSearchRef.current.id === vid ? pickedSearchRef.current : null;
    pickedSearchRef.current = null;

    if (doVid) {
      if (social) {
        setQuickInfo({
          vid: social.id, quick: true, isSocial: true, platform: social.label,
          title: `Fetching ${social.label} video...`,
          channel: social.label, duration: '', views: null, thumb: '',
        });
      } else {
        setQuickInfo({
          vid, quick: true,
          title: fromSearch?.title || 'Fetching details...',
          channel: fromSearch?.channel || '',
          duration: fromSearch?.duration || '',
          views: fromSearch?.views || null,
          thumb: fromSearch?.thumb || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          thumbnail: `https://i.ytimg.com/vi/${vid}/maxresdefault.jpg`,
        });
      }
      setInfoBusy(true);
    } else {
      setQuickInfo(null);
    }

    if (doList) setPhase('fetching');

    const triggerExactVerify = () => {
      if (dead || exactStarted || social) return;
      exactStarted = true;
      setExactBusy(true);
      axios.post(`${API}/api/info/exact`, { url: single }, { signal: ac.signal })
        .then(({ data: exactData }) => {
          if (dead) return;
          setInfo(exactData);
          const vs = (exactData.options || []).map((o) => o.v);
          if (vs.length) {
            setQuality((prev) => {
              if (vs.includes(Number(prev))) return prev;
              const ok = vs.filter((v) => v <= 1080);
              return String(ok.length ? Math.max(...ok) : Math.min(...vs));
            });
          }
        })
        .catch(() => { /* silent: fast data stays usable */ })
        .finally(() => { if (!dead) setExactBusy(false); });
    };

    const applyVideoInfo = (data) => {
      gotInfo = true;
      setInfo(data);
      setQuickInfo(null);
      setThumbBroken(false);
      setInfoBusy(false);
      const vs = (data.options || []).map((o) => o.v);
      const ok = vs.filter((v) => v <= 1080);
      if (vs.length) setQuality(String(ok.length ? Math.max(...ok) : Math.min(...vs)));
      if (data.audio_tracks?.length) {
        const defTrack = data.audio_tracks.find((t) => t.default) || data.audio_tracks[0];
        setAudioLang(defTrack.id || '');
      }
      setScope('video');
      if (data.needs_exact && !social) triggerExactVerify();
    };

    const t = setTimeout(async () => {
      const tasks = [];

      if (doVid) {
        if (!fromSearch && !social) {
          axios.post(`${API}/api/quick`, { url: single }, { signal: ac.signal, timeout: 8000 })
            .then(({ data }) => {
              if (dead || gotInfo) return;
              if (!data.quick && data.options) applyVideoInfo(data);
              else setQuickInfo(data);
            })
            .catch(() => { /* silent */ });
        }

        tasks.push(
          axios.post(`${API}/api/info`, { url: single }, { signal: ac.signal }).then(({ data }) => {
            if (dead) return;
            applyVideoInfo(data);
          }).finally(() => { if (!dead) setInfoBusy(false); })
        );
      }

      if (doList) {
        tasks.push(
          axios.post(`${API}/api/playlist`, { url: single }, { signal: ac.signal }).then(({ data }) => {
            if (dead) return;
            const entries = data.entries.map((e) => ({ ...e, done: done.current.has(e.id) }));
            setPl({ ...data, entries });
            setPicked(new Set(entries.filter((e) => !e.done).map((e) => e.id)));
            setScope('playlist');
          })
        );
      }

      const res = await Promise.allSettled(tasks);
      if (dead) return;
      if (res.length && res.every((r) => r.status === 'rejected' && !axios.isCancel(r.reason))) {
        setQuickInfo(null);
        setInfoBusy(false);
        setMsg({ type: 'error', text: res[0].reason?.response?.data?.message || 'Cannot reach the server yet. Please wait a moment and try again.' });
      }
      setPhase((p) => (p === 'fetching' ? 'idle' : p));
    }, fromSearch ? 40 : 120);

    return () => { dead = true; clearTimeout(t); ac.abort(); };
  }, [single, fetchList, fetchTick]);

  const preview = info || quickInfo;
  const loadingSize = Boolean(single && (infoBusy || exactBusy));
  const totalSec = Number(info?.seconds || 0);
  const audioTracks = !multi && scope === 'video' && info?.audio_tracks?.length > 1 ? info.audio_tracks : [];
  const chapters = !multi && scope === 'video' && info?.chapters?.length ? info.chapters : [];

  const opts = useMemo(() => {
    const one = single && info;
    if (format === 'mp4') {
      const base = info?.options?.length
        ? info.options
        : DEFAULT_RES.filter((v) => v <= maxH).map((v) => ({ v, mb: null, exact: false, fmt_id: null, codec: '' }));
      return base.map((o) => ({
        k: String(o.v),
        label: `${o.v}p`,
        tag: TAG[o.v] || o.codec || '',
        codec: o.codec || '',
        fmt_id: o.fmt_id || null,
        mb: one ? o.mb : null,
        exact: Boolean(one && o.exact),
      }));
    }
    if (format === 'mp3') {
      return ['320', '192', '128'].map((b) => ({
        k: b,
        label: `${b} kbps`,
        tag: b === '320' ? 'Best' : b === '128' ? 'Small' : '',
        codec: 'MP3',
        fmt_id: null,
        mb: one && info.seconds ? +((info.seconds * Number(b) * 1000 / 8 / 1048576) + (cover ? 0.15 : 0)).toFixed(1) : null,
        exact: false,
      }));
    }
    return [{
      k: 'orig',
      label: 'Original',
      tag: 'No re-encode',
      codec: 'M4A',
      fmt_id: null,
      mb: one ? info.audio_size : null,
      exact: Boolean(one && info.audio_exact),
    }];
  }, [format, info, single, maxH, cover]);

  const current = format === 'mp4' ? quality : format === 'mp3' ? abr : 'orig';
  const curOpt = opts.find((o) => o.k === current);
  const pickOpt = (k) => { if (format === 'mp4') setQuality(k); else if (format === 'mp3') setAbr(k); };

  const queueItems = useMemo(() => {
    if (multi) {
      const m = new Map();
      mediaLinks.forEach((u) => {
        const p = parse(u);
        const id = p.vid || p.social?.id;
        if (id && !m.has(id)) {
          m.set(id, {
            id, url: u, title: p.social ? `${p.social.label} video` : u,
            thumb: p.vid ? `https://i.ytimg.com/vi/${p.vid}/default.jpg` : '',
          });
        }
      });
      return [...m.values()];
    }
    if (scope === 'playlist' && pl) {
      return pl.entries.filter((e) => picked.has(e.id))
        .map((e) => ({ id: e.id, url: `https://www.youtube.com/watch?v=${e.id}`, title: e.title, thumb: e.thumb }));
    }
    const id = singleParsed.vid || singleParsed.social?.id;
    return id ? [{ id, url: single, title: preview?.title || single, thumb: preview?.thumb || '' }] : [];
  }, [multi, mediaLinks, scope, pl, picked, single, singleParsed, preview]);

  const toggle = useCallback((id) => {
    setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }, []);

  const openFullSearch = useCallback(() => {
    if (isSearchText) setFsQuery(text.trim());
    setYtFull(true);
  }, [isSearchText, text]);

  const handleFullSearchChange = useCallback((nextOpen) => {
    if (nextOpen) {
      if (isSearchText) setFsQuery(text.trim());
      setYtFull(true);
    } else {
      setYtFull(false);
    }
  }, [isSearchText, text]);

  const handleSelectSearch = useCallback((item) => {
    pickedSearchRef.current = item;
    setSearchDismissed(false);
    setYtFull(false);
    setMsg(null);
    setText(`https://www.youtube.com/watch?v=${item.id}`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const handleClear = useCallback(() => {
    setText('');
    setSearchDismissed(false);
    setMsg(null);
    inputRef.current?.focus();
  }, []);

  // Link pasted -> Fetch that link (NEVER opens YouTube Search); plain text -> YouTube Search
  const handleSmartSearchBtn = useCallback(() => {
    if (single) {
      setMsg(null);
      setFetchTick((n) => n + 1);
      return;
    }
    if (multi) {
      setMsg({ type: 'info', text: `${mediaLinks.length} links ready — tap Download below.` });
      return;
    }
    if (hasUrl) {
      setMsg({ type: 'error', text: 'Unsupported link. Paste a YouTube, Instagram, Facebook or X public video link.' });
      return;
    }
    if (isSearchText) {
      if (showInlineSearch) {
        setFsQuery(text.trim());
        setYtFull(true);
      } else {
        setSearchDismissed(false);
      }
      return;
    }
    openFullSearch();
  }, [single, multi, mediaLinks.length, hasUrl, isSearchText, showInlineSearch, text, openFullSearch]);

  // Visual Clip Slider + 1-Click Smart Presets
  const clipStartSec = useMemo(() => {
    const v = toSec(start);
    return v == null ? 0 : Math.min(Math.max(0, v), Math.max(0, totalSec - 1));
  }, [start, totalSec]);

  const clipEndSec = useMemo(() => {
    const v = toSec(end);
    const fallback = totalSec > 0 ? Math.min(totalSec, Math.max(clipStartSec + 30, 1)) : 30;
    if (v == null) return fallback;
    return totalSec > 0 ? Math.min(Math.max(clipStartSec + 1, v), totalSec) : Math.max(clipStartSec + 1, v);
  }, [end, totalSec, clipStartSec]);

  const toggleClip = (checked) => {
    setClip(checked);
    if (!checked) {
      setPreset('');
      return;
    }
    if (!start && !end) {
      setStart('0:00');
      setEnd(fmtSec(totalSec > 0 ? Math.min(30, totalSec) : 30));
    }
  };

  const applyPreset = (kind) => {
    if (preset === kind) {
      setPreset('');
      return;
    }
    setClip(true);
    setPreset(kind);
    const s = toSec(start) ?? 0;
    const dur = kind === 'gif' ? 10 : 30;
    const e = totalSec > 0 ? Math.min(totalSec, s + dur) : s + dur;
    setStart(fmtSec(s));
    setEnd(fmtSec(Math.max(s + 1, e)));
    if (kind === 'ringtone') {
      setFormat('mp3');
      setAbr('320');
    } else if (kind === 'status') {
      setFormat('mp4');
      const vs = (info?.options || []).map((o) => o.v).filter((v) => v <= 720);
      if (vs.length) setQuality(String(Math.max(...vs)));
    }
  };

  const pickChapter = (ch) => {
    setClip(true);
    setPreset('');
    setStart(fmtSec(ch.start));
    const endT = ch.end || totalSec || (ch.start + 30);
    setEnd(fmtSec(Math.max(ch.start + 1, endT)));
  };

  // Safe Async Subtitle (.SRT) Download — never leaves Vidgo on error
  const downloadSrt = async () => {
    if (!info?.vid || !sub || subBusy) return;
    setSubBusy(true);
    setMsg(null);
    try {
      const res = await axios.get(`${API}/api/subtitle/${info.vid}/${sub}`, {
        responseType: 'blob',
        timeout: 25000,
      });
      const disp = res.headers?.['content-disposition'] || '';
      const match = disp.match(/filename="?([^"]+)"?/i);
      const fname = match?.[1] || `vidgo_${info.vid}_${sub}.srt`;
      saveBlobFile(res.data, fname);
      setMsg({ type: 'ok', text: `Subtitle (${langName(sub)} .SRT) saved to downloads.` });
    } catch (err) {
      const errText = await readBlobError(err, 'Could not download subtitle right now. Please try again.');
      setMsg({ type: 'error', text: errText });
    } finally {
      setSubBusy(false);
    }
  };

  // Safe Async HD Thumbnail Download
  const downloadThumb = async () => {
    if (!preview?.vid || preview.isSocial || thumbBusy) return;
    setThumbBusy(true);
    setMsg(null);
    try {
      const res = await axios.get(`${API}/api/thumb/${preview.vid}`, {
        responseType: 'blob',
        timeout: 15000,
      });
      const disp = res.headers?.['content-disposition'] || '';
      const match = disp.match(/filename="?([^"]+)"?/i);
      const fname = match?.[1] || `vidgo_${preview.vid}_hd.jpg`;
      saveBlobFile(res.data, fname);
      setMsg({ type: 'ok', text: 'HD Thumbnail saved to downloads.' });
    } catch (err) {
      const errText = await readBlobError(err, 'Could not download HD thumbnail.');
      setMsg({ type: 'error', text: errText });
    } finally {
      setThumbBusy(false);
    }
  };

  const paste = async () => {
    try {
      const t = await navigator.clipboard.readText();
      setSearchDismissed(false);
      setText((x) => (x.trim() ? `${x.trim()}\n${t}` : t));
    } catch { setMsg({ type: 'error', text: 'Allow clipboard access, or long-press in the box to paste.' }); }
  };

  const toggleNotify = async (on) => {
    setNotify(on);
    if (on && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  };

  const remember = (it, res, extra) => {
    done.current.add(it.id);
    localStorage.setItem('vidgo_done', JSON.stringify([...done.current].slice(-500)));
    const usedFmt = extra?.formatOverride || format;
    setHistory((h) => [{
      id: Date.now() + Math.random(), url: it.url, title: it.title, thumb: it.thumb, size: res.size,
      type: usedFmt === 'gif' ? 'Animated GIF' : usedFmt === 'mp4' ? `${quality}p video` : usedFmt === 'mp3' ? `MP3 ${abr}k` : 'M4A',
    }, ...h].slice(0, 16));
  };

  const watchJob = (jid, label, qi, qn, signal) => new Promise((resolve, reject) => {
    let lastSeq = -1;
    let settled = false;
    let triggeredSave = false;
    let saveTimer = null;
    let readySnap = null;
    let pollMode = false;
    let es = null;

    const cleanup = () => {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      const openEs = es;
      if (openEs) { openEs.close(); es = null; }
      if (cur.current.es === openEs) cur.current.es = null;
      signal.removeEventListener('abort', onAbort);
    };

    const finish = (val, isErr = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      isErr ? reject(val) : resolve(val);
    };

    const onAbort = () => finish(cancelErr(), true);
    signal.addEventListener('abort', onAbort);

    const triggerBrowserSave = (snap) => {
      if (triggeredSave) return;
      triggeredSave = true;
      readySnap = snap;
      progStore.set({ ...snap, label, qi, qn, stage: 'save', status: 'Sending to your device', detail: snap.size ? `${snap.size} MB` : '' });
      const a = document.createElement('a');
      a.href = `${API}/api/file/${jid}`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      saveTimer = setTimeout(() => {
        finish({ jid, saved: false, size: readySnap.size, name: readySnap.name, note: readySnap.note });
      }, 10000);
    };

    const handleSnap = (s) => {
      if (settled || stop.current) return;
      if (typeof s.seq === 'number' && s.seq < lastSeq) return;
      if (typeof s.seq === 'number') lastSeq = s.seq;

      progStore.set({ ...s, label, qi, qn });

      if (s.state === 'error') return finish(new Error(s.error || 'Download failed.'), true);
      if (s.state === 'cancelled') return finish(cancelErr(), true);
      if (s.state === 'ready' && !triggeredSave) {
        triggerBrowserSave(s);
        return;
      }
      if (triggeredSave && (s.state === 'sending' || s.state === 'delivered')) {
        return finish({
          jid, saved: true,
          size: s.size ?? readySnap?.size,
          name: s.name ?? readySnap?.name,
          note: s.note ?? readySnap?.note,
        });
      }
    };

    const startPollingFallback = async () => {
      if (pollMode || settled) return;
      pollMode = true;
      if (es) { es.close(); es = null; }
      let fails = 0;
      while (!settled && !stop.current) {
        try {
          const { data: s } = await axios.get(`${API}/api/status/${jid}`, { signal });
          fails = 0;
          handleSnap(s);
          if (settled) break;
          await sleep(s.state === 'queued' ? 1400 : 500);
        } catch (e) {
          if (axios.isCancel(e) || e.cancelled || stop.current) return finish(cancelErr(), true);
          if (e.response?.status === 404) {
            if (triggeredSave) {
              return finish({ jid, saved: true, size: readySnap?.size, name: readySnap?.name, note: readySnap?.note });
            }
            return finish(new Error('The server restarted and lost this download. Please try again.'), true);
          }
          if (++fails > 6) return finish(new Error('Connection lost. Check your internet and try again.'), true);
          await sleep(1000);
        }
      }
    };

    if (typeof EventSource !== 'undefined') {
      try {
        es = new EventSource(`${API}/api/events/${jid}`);
        cur.current.es = es;
        let errStreak = 0;

        es.onmessage = (ev) => {
          errStreak = 0;
          try { handleSnap(JSON.parse(ev.data)); } catch { /* ignore */ }
        };

        es.addEventListener('gone', () => {
          if (triggeredSave) {
            finish({ jid, saved: true, size: readySnap?.size, name: readySnap?.name, note: readySnap?.note });
          } else {
            finish(new Error('The server restarted and lost this download. Please try again.'), true);
          }
        });

        es.onerror = () => {
          if (settled || stop.current) return;
          if (++errStreak >= 2 || es.readyState === EventSource.CLOSED) {
            startPollingFallback();
          }
        };
      } catch {
        startPollingFallback();
      }
    } else {
      startPollingFallback();
    }
  });

  const runItem = async (item, label, qi, qn, extra) => {
    const ac = new AbortController();
    cur.current = { ac, es: null, jid: null };
    const { signal } = ac;
    const usedFmt = extra.formatOverride || format;
    const lockedId = !multi && scope === 'video' && usedFmt === 'mp4' && !audioLang ? curOpt?.fmt_id : undefined;
    const body = {
      url: item.url, format: usedFmt, quality, abr, limit, cover, turbo, sponsorblock,
      fmt_id: lockedId,
      audio_id: !multi && scope === 'video' && audioLang ? audioLang : undefined,
      sub: usedFmt === 'mp4' ? sub : '',
      start: extra.start,
      end: extra.end,
      preset: extra.preset,
    };
    const { data } = await axios.post(`${API}/api/download`, body, { signal });
    const jid = data.job;
    cur.current.jid = jid;
    return watchJob(jid, label, qi, qn, signal);
  };

  const runQueue = async (items, extra = {}) => {
    stop.current = false;
    setPhase('processing'); setMsg(null); setFailed([]); setPending([]);
    setRows(Object.fromEntries(items.map((it) => [it.id, { s: 'wait' }])));
    let ok = 0, unsaved = 0, lastErr = '', note = '';
    const bad = [];

    for (let i = 0; i < items.length && !stop.current; i++) {
      const it = items[i];
      const qi = i + 1, qn = items.length;
      const label = qn > 1 ? `Video ${qi} of ${qn}` : '';
      progStore.set({
        resetSpeeds: true, state: 'running', stage: 'connect', percent: 1,
        status: 'Connecting to server', detail: turbo ? 'Turbo engine' : 'Starting job', label, qi, qn,
      });
      setRows((r) => ({ ...r, [it.id]: { s: 'run' } }));

      let res = null;
      for (let a = 0; a < 2 && !res && !stop.current; a++) {
        try {
          res = await runItem(it, label, qi, qn, extra);
        } catch (e) {
          if (e.cancelled || axios.isCancel(e)) break;
          lastErr = e.response?.data?.message || e.message;
          const transient = e.isAxiosError || /restarted|Connection lost/.test(e.message);
          if (e.response?.status === 429) await sleep(6000);
          else if (!transient) break;
        }
      }

      if (res) {
        ok++;
        if (res.note) note = res.note;
        remember(it, res, extra);
        if (!res.saved) {
          unsaved++;
          setPending((p) => [...p, { jid: res.jid, name: res.name, size: res.size }]);
        }
        setRows((r) => ({ ...r, [it.id]: res.saved ? { s: 'done', mb: res.size } : { s: 'save', jid: res.jid } }));
      } else if (!stop.current) {
        bad.push(it);
        setRows((r) => ({ ...r, [it.id]: { s: 'fail' } }));
      }
    }

    setFailed(bad);
    if (stop.current) {
      setRows((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v.s !== 'run' && v.s !== 'wait')));
      setMsg({ type: 'info', text: ok ? `Stopped. ${ok} saved before you cancelled.` : 'Download cancelled.' });
    } else if (!bad.length && !unsaved) {
      setMsg({ type: 'ok', text: `${ok > 1 ? `${ok} videos` : 'Your file'} saved to downloads.${note ? ` ${note}` : ''}` });
    } else if (unsaved) {
      setMsg({ type: 'info', text: 'Browser is waiting for permission. Allow downloads for this site, or tap Save below.' });
    } else {
      setMsg({ type: ok ? 'info' : 'error', text: ok ? `${ok} of ${items.length} saved. ${bad.length} failed: ${lastErr}` : lastErr });
    }

    if (ok && notify && !stop.current) {
      chime();
      if ('Notification' in window && Notification.permission === 'granted') new Notification('Vidgo', { body: 'Your download is ready.' });
    }
    progStore.reset();
    setPhase('idle');
  };

  const download = () => {
    if (!queueItems.length) return setMsg({ type: 'error', text: 'Paste a YouTube, Instagram, Facebook or X link, or search a song.' });
    const useClip = clip && !multi && scope === 'video';
    const s = toSec(start), e = toSec(end);
    if (useClip && (s === null || e === null || e <= s)) {
      return setMsg({ type: 'error', text: 'Enter a valid clip range, for example 0:30 to 1:15.' });
    }
    if (useClip && preset === 'gif' && (e - s) > 20) {
      return setMsg({ type: 'error', text: 'GIF clip max 20 seconds tak rakhein for super-fast export.' });
    }
    const extra = useClip
      ? { start: s, end: e, preset: preset || undefined, formatOverride: preset === 'gif' ? 'gif' : undefined }
      : {};
    return runQueue(queueItems, extra);
  };

  const cancel = () => {
    stop.current = true;
    const { ac, es, jid } = cur.current;
    if (es) es.close();
    if (jid) axios.post(`${API}/api/cancel`, { job: jid }).catch(() => {});
    ac?.abort();
  };

  const count = queueItems.length;
  const mbFormatted = curOpt ? fmtMb(curOpt.mb, curOpt.exact) : null;
  const clipDur = clip && !multi && scope === 'video' ? Math.max(0, (toSec(end) ?? 0) - (toSec(start) ?? 0)) : 0;
  const dlLabel = clip && preset === 'gif' && !multi && scope === 'video'
    ? `Download Animated GIF${clipDur > 0 ? ` · ${clipDur}s` : ''}`
    : `Download${count > 1 ? ` ${count} videos` : ''}${clip && preset === 'ringtone' ? ' Ringtone' : clip && preset === 'status' ? ' WA Status' : ''}${!clip && mbFormatted ? ` · ${mbFormatted}` : ''}`;
  const hasSubs = single && !isSocial && info?.subs?.length;

  return (
    <div className="app">
      <div className="aurora" aria-hidden="true"><i /><i /><i /></div>

      <header className="appbar glass">
        <div className="brand">
          <span className={`reel${busy ? ' spin' : ''}`} aria-hidden="true" />
          <h1>Vidgo</h1>
          {turbo && <span className="turbo-badge" title="Turbo download engine active">TURBO</span>}
        </div>
        <div className="bar-right">
          <span className={`status ${server.up ? 'ok' : 'wait'}`}>{server.up ? 'Online' : 'Connecting'}</span>
          <button
            type="button"
            className="icon-btn"
            disabled={busy}
            onClick={openFullSearch}
            aria-label="Search YouTube"
            title="Explore & Search YouTube"
          >
            <Svg d={IC.search} size={20} />
          </button>
          <button
            type="button"
            className="icon-btn has-badge"
            onClick={() => setSettingsTab('history')}
            aria-label="Recent downloads"
            title="Recent downloads"
          >
            <Svg d={IC.clock} size={20} />
            {history.length > 0 && <i className="ico-dot" />}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setSettingsTab('settings')}
            aria-label="Settings"
            title="Settings"
          >
            <Svg d={IC.sliders} size={20} />
          </button>
        </div>
      </header>

      <div className="layout">
        <div className="main">
          <section className={`sec sec-download card glass${busy ? ' busy' : ''}`}>
            {server.up === false && (
              <div className="banner" role="status">Waking up the server. Free hosting sleeps when idle, this can take up to a minute.</div>
            )}

            <div className="field">
              <div className="head-row">
                <label className="head" htmlFor="link">Search YouTube or paste link</label>
                {inputMode.label ? (
                  <span className={`mode-chip ${inputMode.key}`}>
                    <Svg d={inputMode.icon} size={12} /> {inputMode.label}
                  </span>
                ) : (
                  <span className="kbd-hint" aria-hidden="true">Press <kbd>/</kbd> to search</span>
                )}
              </div>

              {/* Advanced Smart Search & Command Box */}
              <div className={`smart-box${text ? ' filled' : ''}${busy ? ' locked' : ''}`}>
                <div className="smart-input-wrap">
                  <span className={`smart-ico ${inputMode.key}`} aria-hidden="true">
                    <Svg d={inputMode.icon} size={18} />
                  </span>
                  <textarea
                    ref={inputRef}
                    id="link"
                    rows={text.includes('\n') ? Math.min(4, text.split('\n').length) : 1}
                    className={text.includes('\n') ? 'is-multi' : ''}
                    inputMode="search"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck="false"
                    placeholder="Search song or paste YT / IG / FB / X link..."
                    value={text}
                    disabled={busy}
                    onChange={(e) => {
                      setText(e.target.value);
                      setSearchDismissed(false);
                      setMsg(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && text && !busy) {
                        e.preventDefault();
                        handleClear();
                      } else if (e.key === 'Enter' && !e.shiftKey && !multi && !busy) {
                        e.preventDefault();
                        if (isSearchText) setSearchDismissed(false);
                        else if (single && !info && !infoBusy) setFetchTick((n) => n + 1);
                        else if (hasUrl && !single) handleSmartSearchBtn();
                        else download();
                      }
                    }}
                  />
                </div>

                <div className="smart-actions">
                  {text ? (
                    <button
                      type="button"
                      className="btn-clear"
                      onClick={handleClear}
                      disabled={busy}
                      title="Clear input (Esc)"
                    >
                      <span className="btn-ico"><Svg d={IC.x} size={15} /></span>
                      <span>Clear</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-paste"
                      onClick={paste}
                      disabled={busy}
                      title="Paste link from clipboard"
                    >
                      <span className="btn-ico"><Svg d={IC.clip} size={15} /></span>
                      <span>Paste</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className={`btn-search${showInlineSearch ? ' full-ready' : ''}`}
                    onClick={handleSmartSearchBtn}
                    disabled={busy || (Boolean(single) && infoBusy)}
                    title={hasUrl ? 'Fetch link details' : showInlineSearch ? 'Open Full-Screen YouTube view' : 'Search YouTube'}
                  >
                    <span className="btn-ico">
                      <Svg d={hasUrl ? IC.link : showInlineSearch ? IC.expand : IC.search} size={15} />
                    </span>
                    <span>
                      {hasUrl
                        ? (infoBusy ? 'Loading...' : 'Fetch')
                        : showInlineSearch
                          ? 'Full View'
                          : isSearchText
                            ? 'Search'
                            : 'Search YT'}
                    </span>
                  </button>
                </div>
              </div>

              <div className="quick-toggles">
                <label className="toggle">
                  <input type="checkbox" className="switch sm" checked={fetchList} onChange={(e) => setFetchList(e.target.checked)} disabled={busy} />
                  <span>Full playlist</span>
                </label>
                <label className="toggle" title="Fast chunking + parallel streams for maximum speed">
                  <input type="checkbox" className="switch sm" checked={turbo} onChange={(e) => setTurbo(e.target.checked)} disabled={busy} />
                  <span><Svg d={IC.bolt} size={14} /> Turbo</span>
                </label>
                <label className="toggle" title="Auto-remove sponsor & promo segments">
                  <input type="checkbox" className="switch sm" checked={sponsorblock} onChange={(e) => setSponsorblock(e.target.checked)} disabled={busy} />
                  <span><Svg d={IC.shield} size={14} /> SponsorBlock</span>
                </label>
              </div>
              <p className="hint">Search YouTube songs, or paste YouTube, Instagram Reels, Facebook &amp; X links.</p>
            </div>

            {/* Lazy-Loaded YouTube Search (Inline Normal View OR True Full-Screen View) */}
            {(showInlineSearch || ytFull) && (
              <Suspense fallback={<div className="skel" aria-label="Loading YouTube search" />}>
                <YouTubeSearch
                  api={API}
                  query={ytFull ? fsQuery : text.trim()}
                  onQueryChange={ytFull ? setFsQuery : (v) => { setText(v); setSearchDismissed(false); }}
                  fullScreen={ytFull}
                  onFullScreenChange={handleFullSearchChange}
                  onSelect={handleSelectSearch}
                  onClose={() => setSearchDismissed(true)}
                  disabled={busy}
                />
              </Suspense>
            )}

            {phase === 'fetching' && !preview && <div className="skel" aria-label="Loading details" />}

            {/* Instant Preview Card + Click-to-Play YouTube Player + Safe HD Thumb */}
            {!multi && preview && scope === 'video' && (
              <div className={`preview${playing ? ' is-playing' : ''}`}>
                {playing && !preview.isSocial && preview.vid ? (
                  <div className="yt-player-wrap">
                    <iframe
                      src={`https://www.youtube-nocookie.com/embed/${preview.vid}?autoplay=1&rel=0&modestbranding=1`}
                      title={preview.title || 'YouTube preview'}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                    />
                    <button
                      type="button"
                      className="yt-close-btn"
                      onClick={() => setPlaying(false)}
                      aria-label="Close video player"
                      title="Close preview"
                    >
                      <Svg d={IC.x} size={14} /> Close
                    </button>
                  </div>
                ) : (
                  <div
                    className={`thumb${!preview.isSocial && preview.vid ? ' playable' : ''}`}
                    onClick={() => { if (!preview.isSocial && preview.vid) setPlaying(true); }}
                    role={!preview.isSocial && preview.vid ? 'button' : undefined}
                    tabIndex={!preview.isSocial && preview.vid ? 0 : undefined}
                    onKeyDown={(e) => {
                      if (!preview.isSocial && preview.vid && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        setPlaying(true);
                      }
                    }}
                    aria-label={!preview.isSocial && preview.vid ? 'Play video preview' : undefined}
                  >
                    {preview.thumb && !thumbBroken ? (
                      <img src={preview.thumb} alt="" width="320" height="180" onError={() => setThumbBroken(true)} />
                    ) : (
                      <div className="thumb-fallback"><Svg d={IC.globe} size={28} /></div>
                    )}
                    {!preview.isSocial && preview.vid && (
                      <span className="play-overlay" aria-hidden="true">
                        <span className="play-circle">
                          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
                            <path d="M8 5.14v13.72a1 1 0 001.52.85l11.1-6.86a1 1 0 000-1.7L9.52 4.29A1 1 0 008 5.14z" />
                          </svg>
                        </span>
                      </span>
                    )}
                    {preview.duration && <b>{preview.duration}</b>}
                  </div>
                )}

                <div className="preview-body">
                  <p className="title" title={preview.title}>{preview.title}</p>
                  <p className="sub">
                    {[preview.platform, preview.channel, views(preview.views), niceDate(preview.date)].filter(Boolean).join(' · ') || 'Loading video metadata...'}
                  </p>
                  <div className="preview-actions">
                    {!preview.isSocial && preview.vid && (
                      <button
                        type="button"
                        className={`pill-btn${playing ? ' on' : ''}`}
                        onClick={() => setPlaying((p) => !p)}
                      >
                        <Svg d={playing ? IC.x : IC.play} size={14} /> {playing ? 'Close Preview' : 'Play'}
                      </button>
                    )}
                    {!preview.isSocial && preview.vid && (
                      <button
                        type="button"
                        className="pill-btn"
                        onClick={downloadThumb}
                        disabled={thumbBusy}
                      >
                        <Svg d={IC.img} size={14} /> {thumbBusy ? 'Saving...' : 'Save HD Thumb'}
                      </button>
                    )}
                    {loadingSize && (
                      <span className="sync-pill">
                        <i />{infoBusy ? 'Fetching qualities...' : 'Verifying exact sizes...'}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Lazy-Loaded Playlist Panel */}
            {!multi && pl && scope === 'playlist' && (
              <Suspense fallback={<div className="skel" aria-label="Loading playlist" />}>
                <PlaylistPanel
                  api={API}
                  pl={pl}
                  picked={picked}
                  setPicked={setPicked}
                  rows={rows}
                  busy={busy}
                  toggle={toggle}
                />
              </Suspense>
            )}

            {multi && (
              <div className="plist">
                <div className="plist-head">
                  <div><p className="title">{count} videos in queue</p><p className="sub">They download one after another. One playlist link at a time.</p></div>
                </div>
              </div>
            )}

            <div className="seg" style={{ '--i': FORMATS.findIndex(([v]) => v === format), '--n': 3 }} role="group" aria-label="Format">
              {FORMATS.map(([v, l]) => (
                <button key={v} type="button" className={format === v ? 'on' : ''} onClick={() => { setFormat(v); if (preset === 'gif') setPreset(''); }} disabled={busy} aria-pressed={format === v}>{l}</button>
              ))}
            </div>

            <div className="field">
              <div className="head-row">
                <span className="head">{format === 'mp4' ? 'Quality' : format === 'mp3' ? 'Audio quality' : 'Audio'}</span>
                {loadingSize && (
                  <span className="mini-spin">
                    {infoBusy ? 'Fetching exact MB...' : 'Verifying remaining sizes...'}
                  </span>
                )}
              </div>
              <div className="chips" role="group" aria-label="Quality">
                {opts.map((o) => {
                  const sz = fmtMb(o.mb, o.exact);
                  const isChipLoading = !sz && loadingSize;
                  return (
                    <button key={o.k} type="button" className={`opt${current === o.k ? ' on' : ''}`} disabled={busy} aria-pressed={current === o.k} onClick={() => pickOpt(o.k)}>
                      <span className="v">{o.label}{o.tag ? <small>{o.tag}</small> : null}</span>
                      <span className="mb">
                        {sz || (isChipLoading ? (
                          <span className="mb-load" aria-label="Calculating exact size">
                            <i className="mini-ring" /><span>Exact...</span>
                          </span>
                        ) : '-')}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Multi-Audio Language Track Selector (appears only when video has 2+ audio tracks) */}
              {audioTracks.length > 0 && (
                <div className="audio-track-bar">
                  <span className="audio-track-lbl">
                    <Svg d={IC.volume} size={15} /> Audio track
                  </span>
                  <select
                    className="audio-track-sel"
                    value={audioLang}
                    onChange={(e) => setAudioLang(e.target.value)}
                    disabled={busy}
                  >
                    {audioTracks.map((tr) => (
                      <option key={tr.id} value={tr.id}>
                        {tr.label || langName(tr.lang || 'orig')}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <p className="est">
                {count > 1 || (scope === 'playlist' && pl)
                  ? 'Each video has its own size. Exact size shows when it is done.'
                  : curOpt?.mb != null
                    ? `${curOpt.exact ? 'Exact file size' : 'Estimated file size'}: ${fmtMb(curOpt.mb, curOpt.exact)}${curOpt.codec ? ` (${curOpt.codec})` : ''}`
                    : loadingSize
                      ? 'Calculating exact file size for this quality...'
                      : 'Search a video or paste a link to see exact file sizes.'}
                {format === 'mp4' && server.up && maxH < 2160 ? ` Server limit: ${maxH}p.` : ''}
              </p>
            </div>

            <details className="more">
              <summary>
                <span>More options (Subtitles, Clip Cutter{chapters.length ? `, ${chapters.length} Chapters` : ''})</span>
              </summary>
              <div className="more-body">
                {format === 'mp4' && !isSocial && (
                  <div className="field">
                    <span>Subtitles (embed inside video or save .SRT)</span>
                    <div className="sub-row">
                      <select value={sub} onChange={(e) => setSub(e.target.value)} disabled={busy || multi || !hasSubs}>
                        <option value="">{multi ? 'Single video only' : info && !hasSubs ? 'None available' : infoBusy ? 'Loading subtitles...' : 'Off'}</option>
                        {(hasSubs ? info.subs : []).map((c) => <option key={c} value={c}>{langName(c)}</option>)}
                      </select>
                      {sub && info?.vid && (
                        <button
                          type="button"
                          className="srt-btn"
                          style={{ border: 0 }}
                          onClick={downloadSrt}
                          disabled={busy || subBusy}
                        >
                          <Svg d={IC.sub} size={15} /> {subBusy ? 'Saving .SRT...' : 'Save .SRT'}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {!multi && scope === 'video' && (
                  <>
                    {/* 1-Click YouTube Chapter Picker */}
                    {chapters.length > 0 && (
                      <div className="field">
                        <span className="chap-head"><Svg d={IC.bookmark} size={14} /> 1-Click Chapters (tap to select clip)</span>
                        <div className="chap-list">
                          {chapters.map((ch, idx) => (
                            <button
                              key={`${ch.start}-${idx}`}
                              type="button"
                              className="chap-pill"
                              onClick={() => pickChapter(ch)}
                              disabled={busy}
                              title={`${fmtSec(ch.start)} - ${fmtSec(ch.end || totalSec)}`}
                            >
                              <b>{fmtSec(ch.start)}</b>
                              <span>{ch.title}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    <label className="toggle">
                      <input type="checkbox" className="switch" checked={clip} onChange={(e) => toggleClip(e.target.checked)} disabled={busy} />
                      Clip Cutter &amp; Smart Presets (Ringtone / Status / GIF)
                    </label>

                    {clip && (
                      <div className="clip-box">
                        <div className="preset-row">
                          <button type="button" className={`preset-btn${preset === 'ringtone' ? ' on' : ''}`} onClick={() => applyPreset('ringtone')} disabled={busy}>
                            <Svg d={IC.music} size={14} /> 30s Ringtone
                          </button>
                          <button type="button" className={`preset-btn${preset === 'status' ? ' on' : ''}`} onClick={() => applyPreset('status')} disabled={busy}>
                            <Svg d={IC.smartphone} size={14} /> WA Status
                          </button>
                          <button type="button" className={`preset-btn${preset === 'gif' ? ' on' : ''}`} onClick={() => applyPreset('gif')} disabled={busy}>
                            <Svg d={IC.film} size={14} /> 10s GIF
                          </button>
                        </div>

                        {/* Visual Dual-Range Timeline Slider */}
                        {totalSec > 2 && (
                          <div className="clip-slider">
                            <div className="clip-slider-meta">
                              <span>Start: <b>{fmtSec(clipStartSec)}</b></span>
                              <span className="clip-len">{Math.max(1, clipEndSec - clipStartSec)}s selected</span>
                              <span>End: <b>{fmtSec(clipEndSec)}</b></span>
                            </div>
                            <div className="dual-range">
                              <div className="dual-track" />
                              <div
                                className="dual-fill"
                                style={{
                                  left: `${(clipStartSec / totalSec) * 100}%`,
                                  width: `${Math.max(1, ((clipEndSec - clipStartSec) / totalSec) * 100)}%`,
                                }}
                              />
                              <input
                                type="range"
                                min={0}
                                max={totalSec - 1}
                                value={clipStartSec}
                                disabled={busy}
                                aria-label="Clip start time"
                                onChange={(e) => {
                                  const nextS = Math.min(Number(e.target.value), clipEndSec - 1);
                                  setStart(fmtSec(nextS));
                                  if (preset === 'gif' && clipEndSec - nextS > 20) {
                                    setEnd(fmtSec(nextS + 20));
                                  }
                                }}
                              />
                              <input
                                type="range"
                                min={1}
                                max={totalSec}
                                value={clipEndSec}
                                disabled={busy}
                                aria-label="Clip end time"
                                onChange={(e) => {
                                  let nextE = Math.max(Number(e.target.value), clipStartSec + 1);
                                  if (preset === 'gif' && nextE - clipStartSec > 20) nextE = clipStartSec + 20;
                                  setEnd(fmtSec(nextE));
                                }}
                              />
                            </div>
                          </div>
                        )}

                        <div className="grid2">
                          <label className="field">Start
                            <input placeholder="0:30" value={start} onChange={(e) => setStart(e.target.value)} disabled={busy} />
                          </label>
                          <label className="field">End {info?.duration && <span className="sub">(video is {info.duration})</span>}
                            <input placeholder="1:15" value={end} onChange={(e) => setEnd(e.target.value)} disabled={busy} />
                          </label>
                        </div>
                      </div>
                    )}
                  </>
                )}
                {format !== 'mp4' && <p className="sub">Cover art and song tags can be switched in Settings.</p>}
              </div>
            </details>
          </section>

          <div className={`dock glass${busy ? ' active' : ''}`}>
            <LiveProgress active={busy} />
            {pending.map((p) => (
              <a key={p.jid} className="save" href={`${API}/api/file/${p.jid}`} onClick={() => setPending((x) => x.filter((y) => y.jid !== p.jid))}>
                Save {p.name}{p.size ? ` (${p.size} MB)` : ''}
              </a>
            ))}
            {msg && <div className={`msg ${msg.type}`} role="status">{msg.text}</div>}
            <div className="dock-actions">
              {busy
                ? <button type="button" className="danger" onClick={cancel}>Cancel</button>
                : <button type="button" className="primary" onClick={download} disabled={!count || phase === 'fetching'}>{dlLabel}</button>}
              {!busy && failed.length > 0 && <button type="button" className="ghost" onClick={() => runQueue(failed)}>Retry {failed.length} failed</button>}
            </div>
          </div>
        </div>
      </div>

      {/* Lazy-Loaded Settings & Downloads Modal */}
      {settingsTab && (
        <Suspense fallback={null}>
          <SettingsModal
            onClose={() => setSettingsTab(null)}
            initialTab={settingsTab}
            server={server}
            theme={theme}
            setTheme={setTheme}
            turbo={turbo}
            setTurbo={setTurbo}
            sponsorblock={sponsorblock}
            setSponsorblock={setSponsorblock}
            limit={limit}
            setLimit={setLimit}
            cover={cover}
            setCover={setCover}
            notify={notify}
            toggleNotify={toggleNotify}
            history={history}
            setHistory={setHistory}
            onPickHistory={(url) => {
              setText(url);
              setSearchDismissed(false);
              setSettingsTab(null);
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          />
        </Suspense>
      )}
    </div>
  );
}