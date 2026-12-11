import { useState, useEffect } from 'react';

const LIMITS = [
  ['0', 'No limit'],
  ['10', '10 MB/s'],
  ['5', '5 MB/s'],
  ['2', '2 MB/s'],
  ['1', '1 MB/s'],
];

const Svg = ({ d, size = 18 }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const IC = {
  back: 'M19 12H5m0 0l7 7m-7-7l7-7',
  x: 'M6 18L18 6M6 6l12 12',
  sun: 'M12 4V2m0 20v-2m8-8h2M2 12h2m13.7-5.7l1.4-1.4M4.9 19.1l1.4-1.4m0-11.4L4.9 4.9m14.2 14.2l-1.4-1.4M12 17a5 5 0 100-10 5 5 0 000 10z',
  moon: 'M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7l1-8z',
  shield: 'M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z',
  gauge: 'M12 14l4-4M4.9 19a9 9 0 1114.2 0',
  music: 'M9 18V5l12-2v13M9 18a3 3 0 11-6 0 3 3 0 016 0zm12-2a3 3 0 11-6 0 3 3 0 016 0z',
  bell: 'M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9m-4.27 13a2 2 0 01-3.46 0',
  trash: 'M3 6h18m-2 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2',
  rotate: 'M3 12a9 9 0 103-6.7L3 8m0-5v5h5',
  clock: 'M12 7v5l3 2M12 21a9 9 0 100-18 9 9 0 000 18z',
  sliders: 'M4 6h9m4 0h3M4 12h3m4 0h9M4 18h11m4 0h1M13 4v4M7 10v4M15 16v4',
  server: 'M4 6a2 2 0 012-2h12a2 2 0 012 2v4a2 2 0 01-2 2H6a2 2 0 01-2-2V6zm0 10a2 2 0 012-2h12a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2z',
};

export default function SettingsModal({
  onClose,
  server,
  theme,
  setTheme,
  turbo,
  setTurbo,
  sponsorblock,
  setSponsorblock,
  limit,
  setLimit,
  cover,
  setCover,
  notify,
  toggleNotify,
  history,
  setHistory,
  onPickHistory,
  initialTab = 'settings',
}) {
  const [tab, setTab] = useState(initialTab);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const maxResLabel = (server.max_height || 2160) >= 2160 ? '4K UHD' : `${server.max_height}p`;
  const freeGb = server.free_mb ? `${(server.free_mb / 1024).toFixed(1)} GB` : null;

  return (
    <div className="set-backdrop" role="dialog" aria-modal="true" aria-label="Settings and History" onClick={onClose}>
      <div className="set-shell glass" onClick={(e) => e.stopPropagation()}>
        <header className="set-bar">
          <div className="set-bar-left">
            <button type="button" className="icon-btn set-back" onClick={onClose} aria-label="Back">
              <Svg d={IC.back} size={20} />
            </button>
            <div>
              <h2>Vidgo Studio</h2>
              <p className="sub">Preferences & Downloads</p>
            </div>
          </div>
          <button type="button" className="icon-btn set-close-desk" onClick={onClose} aria-label="Close">
            <Svg d={IC.x} size={20} />
          </button>
        </header>

        <div className="set-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'settings'}
            className={`set-tab${tab === 'settings' ? ' on' : ''}`}
            onClick={() => setTab('settings')}
          >
            <Svg d={IC.sliders} size={15} /> Settings
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'history'}
            className={`set-tab${tab === 'history' ? ' on' : ''}`}
            onClick={() => setTab('history')}
          >
            <Svg d={IC.clock} size={15} /> Downloads
            {history.length > 0 && <span className="tab-count">{history.length}</span>}
          </button>
        </div>

        <div className="set-body">
          {tab === 'settings' ? (
            <>
              {/* Live Engine Hero Card */}
              <div className="engine-card">
                <div className="engine-top">
                  <div className="engine-brand">
                    <span className="engine-ico"><Svg d={IC.server} size={18} /></span>
                    <div>
                      <p className="engine-title">Vidgo Engine</p>
                      <p className="sub">
                        {server.up
                          ? `${server.render ? 'Cloud Server' : 'Localhost'} · yt-dlp ${server.yt_dlp || ''}`
                          : 'Connecting to backend...'}
                      </p>
                    </div>
                  </div>
                  <span className={`engine-pill ${server.up ? 'ok' : 'wait'}`}>
                    {server.up ? 'Online' : 'Waking'}
                  </span>
                </div>
                <div className="engine-stats">
                  <div className="estat">
                    <span>Max Quality</span>
                    <b>{maxResLabel}</b>
                  </div>
                  <div className="estat">
                    <span>FFmpeg</span>
                    <b>{server.up ? (server.ffmpeg ? 'Ready' : 'Off') : '...'}</b>
                  </div>
                  <div className="estat">
                    <span>{freeGb ? 'Free Space' : 'Sync Mode'}</span>
                    <b>{freeGb || 'Live SSE'}</b>
                  </div>
                </div>
              </div>

              {/* Group 1: Appearance */}
              <div className="set-section">
                <p className="set-label">Appearance</p>
                <div className="set-group">
                  <div className="set-item">
                    <div className="set-info">
                      <span className="set-ico purple">
                        <Svg d={theme === 'dark' ? IC.moon : IC.sun} size={17} />
                      </span>
                      <div>
                        <b>App Theme</b>
                        <p className="sub">Switch between dark glass & bright light</p>
                      </div>
                    </div>
                    <div className="theme-pick" role="group" aria-label="Theme">
                      <button
                        type="button"
                        className={theme === 'light' ? 'on' : ''}
                        onClick={() => setTheme('light')}
                      >
                        <Svg d={IC.sun} size={14} /> Light
                      </button>
                      <button
                        type="button"
                        className={theme === 'dark' ? 'on' : ''}
                        onClick={() => setTheme('dark')}
                      >
                        <Svg d={IC.moon} size={14} /> Dark
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Group 2: Download Engine */}
              <div className="set-section">
                <p className="set-label">Download Engine</p>
                <div className="set-group">
                  <label className="set-item clickable">
                    <div className="set-info">
                      <span className="set-ico cyan"><Svg d={IC.bolt} size={17} /></span>
                      <div>
                        <b>Turbo Engine</b>
                        <p className="sub">10 MB chunking + parallel streams for max speed</p>
                      </div>
                    </div>
                    <input type="checkbox" className="switch" checked={turbo} onChange={(e) => setTurbo(e.target.checked)} />
                  </label>

                  <label className="set-item clickable">
                    <div className="set-info">
                      <span className="set-ico green"><Svg d={IC.shield} size={17} /></span>
                      <div>
                        <b>SponsorBlock Auto-Cut</b>
                        <p className="sub">Automatically remove sponsor & promo segments</p>
                      </div>
                    </div>
                    <input type="checkbox" className="switch" checked={sponsorblock} onChange={(e) => setSponsorblock(e.target.checked)} />
                  </label>

                  <label className="set-item">
                    <div className="set-info">
                      <span className="set-ico amber"><Svg d={IC.gauge} size={17} /></span>
                      <div>
                        <b>Speed Limit</b>
                        <p className="sub">Cap bandwidth if others share your Wi-Fi</p>
                      </div>
                    </div>
                    <select className="set-select" value={limit} onChange={(e) => setLimit(e.target.value)}>
                      {LIMITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                  </label>
                </div>
              </div>

              {/* Group 3: Audio & Notifications */}
              <div className="set-section">
                <p className="set-label">Audio & Notifications</p>
                <div className="set-group">
                  <label className="set-item clickable">
                    <div className="set-info">
                      <span className="set-ico pink"><Svg d={IC.music} size={17} /></span>
                      <div>
                        <b>Cover Art & MP3 Tags</b>
                        <p className="sub">Embed thumbnail artwork & track metadata</p>
                      </div>
                    </div>
                    <input type="checkbox" className="switch" checked={cover} onChange={(e) => setCover(e.target.checked)} />
                  </label>

                  <label className="set-item clickable">
                    <div className="set-info">
                      <span className="set-ico blue"><Svg d={IC.bell} size={17} /></span>
                      <div>
                        <b>Completion Alert</b>
                        <p className="sub">Play chime & browser notification when saved</p>
                      </div>
                    </div>
                    <input type="checkbox" className="switch" checked={notify} onChange={(e) => toggleNotify(e.target.checked)} />
                  </label>
                </div>
              </div>
            </>
          ) : (
            <div className="set-section">
              <div className="hist-bar">
                <p className="set-label">Recent Downloads ({history.length})</p>
                {history.length > 0 && (
                  <button type="button" className="hist-clear" onClick={() => setHistory([])}>
                    <Svg d={IC.trash} size={14} /> Clear all
                  </button>
                )}
              </div>

              {history.length === 0 ? (
                <div className="hist-empty">
                  <span className="hist-empty-ico"><Svg d={IC.clock} size={26} /></span>
                  <b>No downloads yet</b>
                  <p className="sub">Your saved videos and songs will appear here for 1-tap re-downloads.</p>
                </div>
              ) : (
                <div className="hist-list">
                  {history.map((h) => (
                    <div key={h.id} className="hitem">
                      {h.thumb
                        ? <img src={h.thumb} alt="" loading="lazy" width="84" height="48" />
                        : <span className="noimg" />}
                      <div className="hmeta">
                        <p title={h.title}>{h.title}</p>
                        <div className="hbadges">
                          <span className="hbadge">{h.type}</span>
                          {h.size && <span className="sub">{h.size} MB</span>}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="hist-again"
                        onClick={() => onPickHistory(h.url)}
                        title="Load this video again"
                      >
                        <Svg d={IC.rotate} size={14} /> Again
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}