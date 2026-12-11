import { useState, useEffect, useMemo, memo } from 'react';

const BADGE = { wait: 'Waiting', run: 'Downloading', fail: 'Failed' };
const PAGE_SIZE = 25;

const Svg = ({ d, size = 15 }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const IC_SEARCH = 'M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z';

const Row = memo(function Row({ api, e, on, st, locked, toggle }) {
  const s = st?.s;
  return (
    <label className={`prow${s ? ` ${s}` : ''}`}>
      <input type="checkbox" className="switch sm" checked={on} disabled={locked} onChange={() => toggle(e.id)} />
      <img src={e.thumb} alt="" loading="lazy" decoding="async" width="64" height="36" />
      <span className="ptitle">{e.title}</span>
      <span className="pmeta">
        {s === 'save' ? (
          <a href={`${api}/api/file/${st.jid}`} onClick={(ev) => ev.stopPropagation()}>Tap to save</a>
        ) : s === 'done' ? (
          st.mb ? `${st.mb} MB` : 'Saved'
        ) : s ? (
          BADGE[s]
        ) : e.done ? (
          'Saved before'
        ) : (
          e.duration
        )}
      </span>
    </label>
  );
});

export default function PlaylistPanel({ api, pl, picked, setPicked, rows, busy, toggle }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [shown, setShown] = useState(PAGE_SIZE);

  useEffect(() => {
    setQuery('');
    setFilter('all');
    setShown(PAGE_SIZE);
  }, [pl]);

  useEffect(() => {
    setShown(PAGE_SIZE);
  }, [query, filter]);

  const filtered = useMemo(() => {
    if (!pl) return [];
    const q = query.trim().toLowerCase();
    return pl.entries.filter((e) => {
      if (filter === 'unsaved' && e.done) return false;
      if (filter === 'selected' && !picked.has(e.id)) return false;
      if (q && !e.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [pl, query, filter, picked]);

  const sliced = useMemo(() => filtered.slice(0, shown), [filtered, shown]);
  const remaining = filtered.length - sliced.length;

  const onBodyScroll = (ev) => {
    if (remaining <= 0) return;
    const el = ev.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 120) {
      setShown((n) => Math.min(filtered.length, n + PAGE_SIZE));
    }
  };

  if (!pl) return null;

  return (
    <div className="plist">
      <div className="plist-head">
        <div>
          <p className="title">{pl.title}</p>
          <p className="sub">
            {pl.entries.length} videos
            {pl.total > pl.entries.length ? ` (first ${pl.limit} of ${pl.total})` : ''} · {picked.size} selected
          </p>
        </div>
        <div className="row">
          <button
            type="button"
            className="ghost sm"
            disabled={busy}
            onClick={() => {
              setPicked((prev) => {
                const next = new Set(prev);
                filtered.forEach((e) => next.add(e.id));
                return next;
              });
            }}
          >
            All{query || filter !== 'all' ? ' shown' : ''}
          </button>
          <button type="button" className="ghost sm" disabled={busy} onClick={() => setPicked(new Set())}>
            None
          </button>
        </div>
      </div>

      <div className="plist-tools">
        <div className="search-wrap">
          <Svg d={IC_SEARCH} size={15} />
          <input
            type="search"
            placeholder="Filter playlist videos..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="filter-pills">
          {[['all', 'All'], ['unsaved', 'Unsaved'], ['selected', 'Selected']].map(([k, lbl]) => (
            <button key={k} type="button" className={`fpill${filter === k ? ' on' : ''}`} onClick={() => setFilter(k)}>
              {lbl}
            </button>
          ))}
        </div>
      </div>

      <div className="plist-body" onScroll={onBodyScroll}>
        {sliced.length === 0 ? (
          <p className="sub" style={{ padding: '18px', textAlign: 'center' }}>
            No matching videos in this playlist.
          </p>
        ) : (
          <>
            {sliced.map((e) => (
              <Row key={e.id} api={api} e={e} on={picked.has(e.id)} st={rows[e.id]} locked={busy} toggle={toggle} />
            ))}
            {remaining > 0 && (
              <div className="plist-more">
                <button type="button" className="ghost sm" onClick={() => setShown((n) => n + PAGE_SIZE)}>
                  Show {Math.min(PAGE_SIZE, remaining)} more ({remaining} left)
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}