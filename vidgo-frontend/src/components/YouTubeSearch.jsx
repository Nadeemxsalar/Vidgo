import { useState, useEffect, useRef, useMemo, memo } from 'react';
import { createPortal } from 'react-dom';
import axios from 'axios';

const FILTERS = [
  ['all', 'All'],
  ['songs', 'Songs'],
  ['movies', 'Movies'],
  ['shorts', 'Shorts'],
];

const SORTS = [
  ['relevance', 'Relevant'],
  ['views', 'Most Viewed'],
  ['short', 'Shortest'],
  ['long', 'Longest'],
];

const QUICK_IDEAS = [
  ['Trending Hindi songs', 'songs'],
  ['New Bollywood trailers', 'movies'],
  ['Lofi chill beats', 'songs'],
  ['Viral comedy shorts', 'shorts'],
];

const RECENT_KEY = 'vidgo_recent_searches';
const loadRecent = () => {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
};

const fmtViews = (n) => (n ? `${new Intl.NumberFormat('en', { notation: 'compact' }).format(n)} views` : '');
const avatarChar = (ch) => (ch ? ch.trim().charAt(0).toUpperCase() : 'Y');

const renderHighlighted = (text, typed) => {
  const q = (typed || '').trim().toLowerCase();
  if (!q) return text;
  const lower = text.toLowerCase();
  if (lower.startsWith(q)) {
    return (
      <>
        {text.slice(0, q.length)}
        <b>{text.slice(q.length)}</b>
      </>
    );
  }
  const idx = lower.indexOf(q);
  if (idx === -1) return <b>{text}</b>;
  return (
    <>
      <b>{text.slice(0, idx)}</b>
      {text.slice(idx, idx + q.length)}
      <b>{text.slice(idx + q.length)}</b>
    </>
  );
};

const Svg = ({ d, size = 18 }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const IC = {
  search: 'M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z',
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  back: 'M19 12H5m0 0l7 7m-7-7l7-7',
  x: 'M6 18L18 6M6 6l12 12',
  down: 'M12 4v12m0 0l-4-4m4 4l4-4M4 20h16',
  spark: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z',
  mic: 'M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3zM19 10v2a7 7 0 01-14 0v-2M12 19v4m-4 0h8',
  clock: 'M12 7v5l3 2M12 21a9 9 0 100-18 9 9 0 000 18z',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  arrowUpLeft: 'M17 17L7 7m0 0v8m0-8h8',
};

const VideoCard = memo(function VideoCard({ item, onSelect, disabled, compact, listView }) {
  return (
    <button
      type="button"
      className={`yt-card${compact ? ' compact' : ''}${listView ? ' list-row' : ''}`}
      disabled={disabled}
      onClick={() => onSelect(item)}
    >
      <div className="yt-thumb">
        <img src={item.thumb} alt="" loading="lazy" decoding="async" width="320" height="180" />
        {item.is_short && <span className="yt-short-tag">SHORTS</span>}
        {item.duration && <span className="yt-dur">{item.duration}</span>}
        <span className="yt-dl-pill" aria-hidden="true">
          <Svg d={IC.down} size={13} /> Select
        </span>
      </div>
      <div className="yt-meta">
        <div className="yt-meta-row">
          <span className="yt-av" aria-hidden="true">{avatarChar(item.channel)}</span>
          <div className="yt-meta-txt">
            <p className="yt-title" title={item.title}>{item.title}</p>
            <p className="yt-sub">
              {[item.channel, fmtViews(item.views)].filter(Boolean).join(' · ') || 'YouTube'}
            </p>
          </div>
        </div>
      </div>
    </button>
  );
});

export default function YouTubeSearch({
  api,
  query,
  onQueryChange,
  fullScreen,
  onFullScreenChange,
  onSelect,
  onClose,
  disabled,
}) {
  const [filter, setFilter] = useState('all');
  const [sortBy, setSortBy] = useState('relevance');
  const [viewMode, setViewMode] = useState('grid');
  const [limit, setLimit] = useState(12);
  const [items, setItems] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [err, setErr] = useState('');
  const [localQ, setLocalQ] = useState(query);
  const [instantTick, setInstantTick] = useState(0);

  // Advance Search: Autocomplete, Recent Searches & Voice
  const [suggests, setSuggests] = useState([]);
  const [showSuggest, setShowSuggest] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [recent, setRecent] = useState(loadRecent);
  const [listening, setListening] = useState(false);

  const inputRef = useRef(null);
  const searchWrapRef = useRef(null);
  const recRef = useRef(null);
  const canVoice = typeof window !== 'undefined' && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  useEffect(() => {
    setLocalQ(query);
  }, [query]);

  useEffect(() => {
    setLimit(12);
  }, [query, filter]);

  const saveRecent = (q) => {
    const clean = q.trim();
    if (clean.length < 2) return;
    setRecent((prev) => {
      const next = [clean, ...prev.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, 8);
      try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };

  const removeRecent = (q) => {
    setRecent((prev) => {
      const next = prev.filter((x) => x !== q);
      try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };

  // Lock background scroll & handle Escape in Full-Screen mode
  useEffect(() => {
    if (!fullScreen) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (showSuggest) {
          setShowSuggest(false);
          setActiveIdx(-1);
        } else {
          onFullScreenChange(false);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    if (!query.trim()) setTimeout(() => inputRef.current?.focus(), 60);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
      recRef.current?.stop?.();
    };
  }, [fullScreen, onFullScreenChange, query, showSuggest]);

  // Dismiss suggestions cleanly on outside click / tap (without breaking scroll inside dropdown)
  useEffect(() => {
    if (!fullScreen || !showSuggest) return undefined;
    const onOutside = (e) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target)) {
        setShowSuggest(false);
        setActiveIdx(-1);
      }
    };
    document.addEventListener('pointerdown', onOutside, true);
    return () => document.removeEventListener('pointerdown', onOutside, true);
  }, [fullScreen, showSuggest]);

  // Live Autocomplete Suggestions (only in Full-Screen while typing)
  useEffect(() => {
    const q = localQ.trim();
    if (!fullScreen || !showSuggest || q.length < 2) {
      setSuggests([]);
      setActiveIdx(-1);
      return undefined;
    }
    let dead = false;
    const ac = new AbortController();
    const t = setTimeout(async () => {
      try {
        const { data } = await axios.get(`${api}/api/suggest`, {
          params: { q },
          signal: ac.signal,
          timeout: 4000,
        });
        if (!dead) {
          setSuggests((data.suggestions || []).slice(0, 8));
          setActiveIdx(-1);
        }
      } catch {
        if (!dead) setSuggests([]);
      }
    }, 140);
    return () => { dead = true; clearTimeout(t); ac.abort(); };
  }, [api, localQ, fullScreen, showSuggest]);

  // Merge matching recent searches + live YouTube suggestions (deduplicated)
  const dropdownItems = useMemo(() => {
    const q = localQ.trim().toLowerCase();
    if (!q) return [];
    const seen = new Set();
    const out = [];

    for (const r of recent) {
      const rl = r.toLowerCase();
      if (rl.includes(q) && !seen.has(rl)) {
        seen.add(rl);
        out.push({ text: r, isRecent: true });
        if (out.length >= 2) break;
      }
    }

    for (const s of suggests) {
      const sl = s.trim().toLowerCase();
      if (sl && !seen.has(sl)) {
        seen.add(sl);
        out.push({ text: s.trim(), isRecent: false });
        if (out.length >= 8) break;
      }
    }
    return out;
  }, [localQ, recent, suggests]);

  // Debounced, abortable search fetch
  useEffect(() => {
    const q = (query || '').trim();
    if (q.length < 2) {
      setItems([]);
      setHasMore(false);
      setErr('');
      setLoading(false);
      setLoadingMore(false);
      return undefined;
    }

    let dead = false;
    const ac = new AbortController();
    const isMore = limit > 12;
    if (isMore) setLoadingMore(true);
    else setLoading(true);
    setErr('');

    const delay = isMore || instantTick > 0 ? 0 : 340;
    const timer = setTimeout(async () => {
      try {
        const { data } = await axios.post(
          `${api}/api/search`,
          { q, filter, limit },
          { signal: ac.signal, timeout: 20000 }
        );
        if (dead) return;
        setItems(data.items || []);
        setHasMore(Boolean(data.has_more));
        if ((data.items || []).length > 0) saveRecent(q);
      } catch (e) {
        if (dead || axios.isCancel(e)) return;
        setErr(e.response?.data?.message || 'Search failed. Check server connection and retry.');
      } finally {
        if (!dead) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    }, delay);

    return () => {
      dead = true;
      clearTimeout(timer);
      ac.abort();
    };
  }, [api, query, filter, limit, instantTick]);

  // Client-side instant sorting (zero extra server load)
  const sortedItems = useMemo(() => {
    if (sortBy === 'relevance' || items.length < 2) return items;
    const arr = [...items];
    if (sortBy === 'views') arr.sort((a, b) => (b.views || 0) - (a.views || 0));
    else if (sortBy === 'short') arr.sort((a, b) => (a.seconds || 999999) - (b.seconds || 999999));
    else if (sortBy === 'long') arr.sort((a, b) => (b.seconds || 0) - (a.seconds || 0));
    return arr;
  }, [items, sortBy]);

  const runSearchNow = (val) => {
    const cleanQ = (val ?? localQ).trim();
    if (!cleanQ) {
      inputRef.current?.focus();
      return;
    }
    setLocalQ(cleanQ);
    setShowSuggest(false);
    setActiveIdx(-1);
    onQueryChange(cleanQ);
    setInstantTick((n) => n + 1);
    inputRef.current?.blur();
  };

  const fillSuggestion = (val) => {
    const next = val.trim();
    setLocalQ(next);
    setActiveIdx(-1);
    setShowSuggest(true);
    onQueryChange(next);
    inputRef.current?.focus();
  };

  const submitFullSearch = (e) => {
    e.preventDefault();
    if (showSuggest && activeIdx >= 0 && dropdownItems[activeIdx]) {
      runSearchNow(dropdownItems[activeIdx].text);
    } else {
      runSearchNow(localQ);
    }
  };

  const onInputKeyDown = (e) => {
    if (!showSuggest || dropdownItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % dropdownItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i <= 0 ? dropdownItems.length - 1 : i - 1));
    } else if (e.key === 'Tab' && activeIdx >= 0 && dropdownItems[activeIdx]) {
      e.preventDefault();
      fillSuggestion(dropdownItems[activeIdx].text);
    }
  };

  const clearFullSearch = () => {
    setLocalQ('');
    setSuggests([]);
    setShowSuggest(false);
    setActiveIdx(-1);
    onQueryChange('');
    setInstantTick(0);
    inputRef.current?.focus();
  };

  const toggleVoice = () => {
    if (!canVoice) return;
    if (listening) {
      recRef.current?.stop?.();
      setListening(false);
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.lang = 'en-IN';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onstart = () => setListening(true);
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    rec.onresult = (ev) => {
      const transcript = Array.from(ev.results).map((r) => r[0].transcript).join('');
      setLocalQ(transcript);
      if (ev.results[ev.results.length - 1]?.isFinal) {
        runSearchNow(transcript);
      }
    };
    recRef.current = rec;
    try { rec.start(); } catch { setListening(false); }
  };

  const pickIdea = (text, flt) => {
    setFilter(flt);
    runSearchNow(text);
  };

  const handlePick = (item) => {
    onFullScreenChange(false);
    onSelect(item);
  };

  const renderBody = (isFull) => {
    const isList = isFull && viewMode === 'list';

    if (loading && items.length === 0) {
      return (
        <div className={isList ? 'yt-list' : isFull ? 'yt-grid' : 'yt-grid compact'}>
          {Array.from({ length: isFull ? 8 : 4 }).map((_, i) => (
            <div key={i} className="yt-skel">
              <div className="yt-skel-img" />
              <div className="yt-skel-line" />
              <div className="yt-skel-line short" />
            </div>
          ))}
        </div>
      );
    }

    if (err) return <div className="msg error">{err}</div>;

    if (!query.trim() || query.trim().length < 2) {
      return (
        <div className="yt-empty">
          <span className="yt-empty-ico"><Svg d={IC.search} size={26} /></span>
          <p>Search any song, movie, trailer or video</p>
          <span className="sub">Tap any video to preview or download in HD / MP3.</span>

          {recent.length > 0 && (
            <div className="yt-recent-wrap">
              <span className="yt-recent-lbl">Recent searches</span>
              <div className="yt-ideas">
                {recent.map((r) => (
                  <span key={r} className="yt-recent-chip">
                    <button type="button" className="yt-recent-go" onClick={() => runSearchNow(r)}>
                      <Svg d={IC.clock} size={13} /> {r}
                    </button>
                    <button type="button" className="yt-recent-del" onClick={() => removeRecent(r)} aria-label={`Remove ${r}`}>
                      <Svg d={IC.x} size={11} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="yt-ideas">
            {QUICK_IDEAS.map(([label, flt]) => (
              <button key={label} type="button" className="yt-idea-pill" onClick={() => pickIdea(label, flt)}>
                <Svg d={IC.spark} size={13} /> {label}
              </button>
            ))}
          </div>
        </div>
      );
    }

    if (sortedItems.length === 0) {
      return (
        <div className="yt-empty">
          <p>No results found for "{query.trim()}"</p>
          <span className="sub">Try a different keyword or switch the filter above.</span>
        </div>
      );
    }

    return (
      <>
        <div className={isList ? 'yt-list' : isFull ? 'yt-grid' : 'yt-grid compact'}>
          {sortedItems.map((it) => (
            <VideoCard
              key={it.id}
              item={it}
              onSelect={handlePick}
              disabled={disabled}
              compact={!isFull}
              listView={isList}
            />
          ))}
        </div>
        {hasMore && (
          <div className="yt-more-wrap">
            <button
              type="button"
              className="yt-more-btn"
              disabled={loadingMore}
              onClick={() => setLimit((n) => Math.min(30, n + 10))}
            >
              {loadingMore ? 'Loading more...' : 'Load more results'}
            </button>
          </div>
        )}
      </>
    );
  };

  // ---- TRUE 100% FULL-SCREEN YOUTUBE PRO VIEW ----
  if (fullScreen) {
    return createPortal(
      <div className="yt-fs-backdrop" role="dialog" aria-modal="true" aria-label="YouTube Search">
        <div className="yt-fs-shell">
          <header className="yt-fs-bar">
            <button
              type="button"
              className="icon-btn yt-back"
              onClick={() => onFullScreenChange(false)}
              aria-label="Exit full screen"
            >
              <Svg d={IC.back} size={20} />
            </button>

            <div className="yt-fs-search-wrap" ref={searchWrapRef}>
              <form className={`yt-fs-form${localQ ? ' has-text' : ''}${listening ? ' listening' : ''}`} onSubmit={submitFullSearch}>
                <span className="yt-fs-lead" aria-hidden="true">
                  {loading ? <i className="spin-ring" /> : <Svg d={IC.search} size={17} />}
                </span>
                <input
                  ref={inputRef}
                  type="search"
                  placeholder={listening ? 'Listening... speak now' : 'Search songs, movies, videos...'}
                  value={localQ}
                  autoComplete="off"
                  onFocus={() => setShowSuggest(true)}
                  onKeyDown={onInputKeyDown}
                  onChange={(e) => {
                    setLocalQ(e.target.value);
                    setShowSuggest(true);
                    setActiveIdx(-1);
                    setInstantTick(0);
                    onQueryChange(e.target.value);
                  }}
                />
                <div className="yt-fs-acts">
                  {canVoice && (
                    <button
                      type="button"
                      className={`yt-fs-mic${listening ? ' on' : ''}`}
                      onClick={toggleVoice}
                      aria-label="Voice search"
                      title={listening ? 'Stop listening' : 'Voice search'}
                    >
                      <Svg d={IC.mic} size={15} />
                    </button>
                  )}
                  {localQ && (
                    <button
                      type="button"
                      className="yt-fs-clear"
                      onClick={clearFullSearch}
                      aria-label="Clear search"
                      title="Clear search"
                    >
                      <Svg d={IC.x} size={14} />
                      <span>Clear</span>
                    </button>
                  )}
                  <button
                    type="submit"
                    className="yt-fs-go"
                    disabled={loading && !localQ.trim()}
                    aria-label="Search"
                  >
                    <Svg d={IC.search} size={15} />
                    <span>Search</span>
                  </button>
                </div>
              </form>

              {/* Live YouTube Autocomplete Dropdown */}
              {showSuggest && dropdownItems.length > 0 && (
                <ul className="yt-suggest-box" role="listbox" aria-label="Search suggestions">
                  <li className="yt-sug-head" aria-hidden="true">
                    <span>Suggestions</span>
                    <span>Tap to search</span>
                  </li>
                  {dropdownItems.map((it, idx) => (
                    <li
                      key={`${it.isRecent ? 'r' : 's'}-${it.text}`}
                      className={`yt-sug-row${idx === activeIdx ? ' active' : ''}`}
                      role="option"
                      aria-selected={idx === activeIdx}
                    >
                      <button
                        type="button"
                        className="yt-suggest-item"
                        onClick={() => runSearchNow(it.text)}
                      >
                        <span className={`yt-sug-ico${it.isRecent ? ' hist' : ''}`} aria-hidden="true">
                          <Svg d={it.isRecent ? IC.clock : IC.search} size={14} />
                        </span>
                        <span className="yt-sug-text">
                          {renderHighlighted(it.text, localQ)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="yt-sug-fill"
                        onClick={() => fillSuggestion(it.text)}
                        aria-label={`Fill "${it.text}" into search box`}
                        title="Insert into search box"
                      >
                        <Svg d={IC.arrowUpLeft} size={15} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </header>

          <div className="yt-fs-chips">
            <div className="yt-chip-group">
              {FILTERS.map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  className={`yt-chip${filter === k ? ' on' : ''}`}
                  onClick={() => setFilter(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <div className="yt-fs-controls">
              <select
                className="yt-sort-select"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
                aria-label="Sort results"
              >
                {SORTS.map(([k, lbl]) => <option key={k} value={k}>Sort: {lbl}</option>)}
              </select>
              <div className="yt-view-toggle" role="group" aria-label="Layout view">
                <button type="button" className={viewMode === 'grid' ? 'on' : ''} onClick={() => setViewMode('grid')} title="Grid view">
                  <Svg d={IC.grid} size={15} />
                </button>
                <button type="button" className={viewMode === 'list' ? 'on' : ''} onClick={() => setViewMode('list')} title="List view">
                  <Svg d={IC.list} size={15} />
                </button>
              </div>
            </div>
          </div>

          <div className="yt-fs-body">
            {renderBody(true)}
          </div>
        </div>
      </div>,
      document.body
    );
  }

  // ---- NORMAL INLINE VIEW (Below Search Box) ----
  return (
    <div className="yt-panel">
      <div className="yt-panel-head">
        <div className="yt-panel-title">
          <span className="yt-badge">YT</span>
          <div>
            <p className="title">Search results</p>
            <p className="sub">Tap any video to preview or download</p>
          </div>
        </div>
        <div className="yt-panel-acts">
          <button
            type="button"
            className="btn-search sm"
            onClick={() => onFullScreenChange(true)}
            title="Open Full-Screen YouTube view"
          >
            <span className="btn-ico"><Svg d={IC.expand} size={13} /></span>
            <span>Full Screen</span>
          </button>
          <button
            type="button"
            className="btn-clear icon-only"
            onClick={onClose}
            aria-label="Close search"
            title="Close search"
          >
            <Svg d={IC.x} size={15} />
          </button>
        </div>
      </div>

      <div className="yt-inline-chips">
        {FILTERS.map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            className={`yt-chip${filter === k ? ' on' : ''}`}
            onClick={() => setFilter(k)}
          >
            {lbl}
          </button>
        ))}
      </div>

      <div className="yt-inline-body">
        {renderBody(false)}
      </div>
    </div>
  );
}