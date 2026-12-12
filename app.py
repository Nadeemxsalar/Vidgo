"""Vidgo Backend v3.5 — 0.4s Instant Exact MB Engine, Multi-Audio Tracks, Chapters, Social Downloader (IG/FB/X), GIF/Status/Ringtone Presets & Range Downloads."""
import os, re, time, json, gzip, html, uuid, shutil, hashlib, tempfile, threading, contextlib, mimetypes, importlib.util, subprocess
import xml.etree.ElementTree as ET
from urllib.error import HTTPError
from urllib.parse import quote, quote_plus, urlparse, parse_qs, unquote
from urllib.request import Request, urlopen, HTTPRedirectHandler, build_opener
from flask import Flask, request, jsonify, Response, send_from_directory, abort, stream_with_context
from flask_cors import CORS
import yt_dlp
from yt_dlp.utils import download_range_func, DownloadCancelled

BASE = os.path.dirname(os.path.abspath(__file__))
IS_RENDER = bool(os.environ.get('RENDER'))

def env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default

# ---- Auto-Switching Limits (Localhost vs Render) ---------------------------------------
MAX_JOBS = env_int('MAX_JOBS', 1 if IS_RENDER else 3)
MAX_QUEUE = env_int('MAX_QUEUE', 12 if IS_RENDER else 24)
MAX_PER_IP = env_int('MAX_PER_IP', 3 if IS_RENDER else 6)
MAX_HEIGHT = env_int('MAX_HEIGHT', 1080 if IS_RENDER else 2160)
MAX_PLAYLIST = env_int('MAX_PLAYLIST', 50 if IS_RENDER else 200)
MAX_MB = env_int('MAX_MB', 800 if IS_RENDER else 0)
MIN_FREE_MB = env_int('MIN_FREE_MB', 300)
READY_TTL = 600

YT_CLIENTS = [c.strip() for c in os.environ.get('YT_CLIENTS', '').split(',') if c.strip()]
YT_DEBUG = bool(os.environ.get('YT_DEBUG'))

TMP = os.path.join(tempfile.gettempdir(), 'vidgo_tmp')
shutil.rmtree(TMP, ignore_errors=True)
os.makedirs(TMP, exist_ok=True)

YDL_CACHE = os.path.join(tempfile.gettempdir(), 'vidgo_ydl_cache')
os.makedirs(YDL_CACHE, exist_ok=True)

COOKIE_SRC = next((p for p in (os.environ.get('COOKIES_FILE'), '/etc/secrets/cookies.txt',
                               os.path.join(BASE, 'cookies.txt')) if p and os.path.isfile(p)), None)
IG_COOKIE_SRC = next((p for p in (os.environ.get('IG_COOKIES_FILE'), '/etc/secrets/ig_cookies.txt',
                                  os.path.join(BASE, 'ig_cookies.txt')) if p and os.path.isfile(p)), None)

def find_ffmpeg():
    if shutil.which('ffmpeg'):
        return None
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None

FFMPEG = find_ffmpeg()

app = Flask(__name__, static_folder='dist', static_url_path='/')
app.config['JSON_SORT_KEYS'] = False
CORS(app)

# ---- Constants & Shared State ----------------------------------------------------------
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
ANDROID_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip'
ANDROID_VR_UA = 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'
IOS_UA = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'

INNERTUBE_PROFILES = (
    (ANDROID_VR_UA, {
        'clientName': 'ANDROID_VR',
        'clientVersion': '1.60.19',
        'deviceMake': 'Oculus',
        'deviceModel': 'Quest 3',
        'osName': 'Android',
        'osVersion': '12L',
        'androidSdkVersion': 32,
        'hl': 'en',
        'gl': 'IN',
    }),
    (ANDROID_UA, {
        'clientName': 'ANDROID',
        'clientVersion': '20.10.38',
        'androidSdkVersion': 34,
        'hl': 'en',
        'gl': 'IN',
    }),
    (IOS_UA, {
        'clientName': 'IOS',
        'clientVersion': '20.10.4',
        'deviceModel': 'iPhone16,2',
        'hl': 'en',
        'gl': 'IN',
    }),
)

ANSI = re.compile(r'\x1b\[[0-9;]*m')
VID = re.compile(r'(?:v=|youtu\.be/|shorts/|live/|embed/)([\w-]{11})')
LST = re.compile(r'[?&]list=((?:PL|UU|OL|FL|LL|WL|VL)[\w-]{8,62})')
SOCIAL_PATTERNS = (
    ('instagram', re.compile(r'https?://(?:www\.|m\.)?(?:instagram\.com|instagr\.am)/(?:reel|reels|p|tv|stories|share)/[\w.-]+(?:/[\w.-]+)*', re.I), 'Instagram'),
    ('facebook', re.compile(r'https?://(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.watch)/\S+', re.I), 'Facebook'),
    ('twitter', re.compile(r'https?://(?:www\.|mobile\.)?(?:x\.com|twitter\.com)/\S+/status/\d+', re.I), 'X / Twitter'),
)
ALLOWED_REDIRECT_SUFFIXES = ('instagram.com', 'instagr.am', 'facebook.com', 'fb.watch', 'fb.com')
FMT_ID_RE = re.compile(r'^[\w.-]+(?:\+[\w.-]+)?$')
AUDIO_ID_RE = re.compile(r'^(?:lang:[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,4})?|[\w.-]+)$')
RANGE_RE = re.compile(r'^bytes=(\d*)-(\d*)$')
VTT_TIME_RE = re.compile(r'(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})')
CHAPTER_LINE_RE = re.compile(r'^\s*[\[(]?(\d{1,2}:\d{2}(?::\d{2})?)[\])]?\s*(?:[-–—|:\.]+\s*)?(.+?)\s*$')
CODEC_RE = re.compile(r'codecs="([^"]+)"')
MEDIA = ('.mp4', '.mp3', '.m4a', '.mkv', '.webm', '.opus', '.gif')
NON_MEDIA_HOOK = ('.srt', '.vtt', '.json3', '.srv1', '.srv2', '.srv3', '.ttml', '.jpg', '.jpeg', '.png', '.webp', '.description', '.info.json')
STD_RES = {144, 240, 360, 480, 720, 1080, 1440, 2160}
SPONSOR_CATS = ['sponsor', 'selfpromo', 'interaction']
ISO_LANG = {'en': 'eng', 'hi': 'hin', 'ur': 'urd', 'es': 'spa', 'fr': 'fra', 'de': 'deu', 'ja': 'jpn', 'ko': 'kor', 'pt': 'por', 'ru': 'rus', 'ar': 'ara'}

JOBS, CACHE, INFLIGHT = {}, {}, {}
LOCK = threading.Lock()
SEM = threading.BoundedSemaphore(MAX_JOBS)

HARD = ('private video', 'confirm your age', 'age-restricted', 'members-only', 'join this channel',
        'not available in your country', 'blocked it', 'live event', 'premieres', 'video unavailable',
        'removed by the uploader', 'sign in', 'not a bot', '429', 'too many requests', 'login required')

# ---- Middleware: Automatic Gzip Compression for JSON APIs ------------------------------
@app.after_request
def compress_json(resp):
    try:
        if (
            resp.status_code == 200
            and not resp.direct_passthrough
            and resp.mimetype == 'application/json'
            and 'gzip' in (request.headers.get('Accept-Encoding') or '').lower()
            and 'Content-Encoding' not in resp.headers
        ):
            data = resp.get_data()
            if len(data) > 1024:
                gz = gzip.compress(data, compresslevel=5)
                resp.set_data(gz)
                resp.headers['Content-Encoding'] = 'gzip'
                resp.headers['Content-Length'] = str(len(gz))
                resp.headers['Vary'] = 'Accept-Encoding'
    except Exception:
        pass
    return resp

# ---- Helpers ---------------------------------------------------------------------------
def clean(s):
    return ANSI.sub('', str(s or '')).strip()

def parse(u):
    u = u or ''
    v, l = VID.search(u), LST.search(u)
    return (v.group(1) if v else None), (l.group(1) if l else None)

def parse_social(u):
    u = str(u or '').strip()
    if not u.startswith(('http://', 'https://')):
        return None
    for key, pat, label in SOCIAL_PATTERNS:
        if pat.search(u):
            hid = f'{key}_{hashlib.md5(u.encode("utf-8")).hexdigest()[:12]}'
            return {'key': key, 'label': label, 'url': u, 'id': hid}
    return None

def fmt_dur(s):
    s = max(0, int(s or 0))
    h, r = divmod(s, 3600)
    m, s = divmod(r, 60)
    return f'{h}:{m:02d}:{s:02d}' if h else f'{m}:{s:02d}'

def parse_dur_str(txt):
    if not txt or ':' not in txt:
        return 0
    parts = txt.strip().split(':')
    if len(parts) > 3 or not all(p.isdigit() for p in parts):
        return 0
    sec = 0
    for p in parts:
        sec = sec * 60 + int(p)
    return sec

def parse_views_str(txt):
    if not txt:
        return None
    s = txt.lower().replace(',', '').replace('views', '').replace('view', '').strip()
    m = re.search(r'(\d+(?:\.\d+)?)\s*([kmb])?', s)
    if not m:
        return None
    val = float(m.group(1))
    mult = {'k': 1_000, 'm': 1_000_000, 'b': 1_000_000_000}.get(m.group(2), 1)
    return int(val * mult)

def fmt_speed(bps):
    if not bps or bps <= 0:
        return ''
    if bps >= 1048576:
        return f'{bps / 1048576:.1f} MB/s'
    if bps >= 1024:
        return f'{bps / 1024:.0f} KB/s'
    return f'{int(bps)} B/s'

def fmt_eta(sec):
    if sec is None or sec < 0:
        return ''
    return fmt_dur(sec)

def safe_filename(name):
    cleaned = re.sub(r'[\x00-\x1f<>:"/\\|?*]+', ' ', name or '').strip(' .')
    return cleaned or 'vidgo_video.mp4'

def is_hard(e):
    low = clean(e).lower()
    return any(k in low for k in HARD)

def friendly(e):
    m = clean(e).replace('ERROR: ', '')
    low = m.lower()
    if 'private video' in low: return 'This video is private.'
    if 'confirm your age' in low or 'age-restricted' in low: return 'Age-restricted video. Add cookies.txt from a logged-in account to download it.'
    if 'members-only' in low or 'join this channel' in low: return 'Members-only video. It needs cookies from a member account.'
    if 'not available in your country' in low or 'blocked it' in low: return "This video is blocked in the server's country."
    if 'live event' in low or 'premieres' in low: return 'This is a live stream or premiere that is not finished yet.'
    if 'video unavailable' in low or 'removed by the uploader' in low: return 'This video is unavailable or was removed.'
    if '429' in m or 'too many requests' in low: return 'Rate limited right now. Wait 30–60 seconds and retry.'
    if 'login required' in low or ('instagram' in low and ('login' in low or 'empty media' in low or 'rate-limit' in low)):
        return 'Instagram blocked anonymous access for this link. Try a public /reel/ link or add ig_cookies.txt.'
    if 'sign in' in low or 'not a bot' in low: return 'YouTube wants a sign-in check from this server. Add cookies.txt.'
    if '403' in m: return 'Server refused the file (HTTP 403). Run: python -m pip install -U "yt-dlp[default]"'
    if 'requested format is not available' in low: return 'No downloadable format was found for this video. Update yt-dlp and try again.'
    return m[:300]

def http_get_bytes(url, timeout=5, extra_headers=None):
    headers = {
        'User-Agent': UA,
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip',
        'Cookie': 'CONSENT=YES+cb; SOCS=CAI',
    }
    if extra_headers:
        headers.update(extra_headers)
    req = Request(url, headers=headers)
    with urlopen(req, timeout=timeout) as r:
        raw = r.read()
        if (r.headers.get('Content-Encoding') or '').lower() == 'gzip':
            raw = gzip.decompress(raw)
        return raw

def http_post_json(url, payload, timeout=6, extra_headers=None):
    headers = {
        'Content-Type': 'application/json',
        'User-Agent': ANDROID_UA,
        'Accept-Encoding': 'gzip',
    }
    if extra_headers:
        headers.update(extra_headers)
    req = Request(url, data=json.dumps(payload).encode('utf-8'), headers=headers, method='POST')
    with urlopen(req, timeout=timeout) as r:
        raw = r.read()
        if (r.headers.get('Content-Encoding') or '').lower() == 'gzip':
            raw = gzip.decompress(raw)
        return json.loads(raw.decode('utf-8', errors='ignore'))

@contextlib.contextmanager
def scratch():
    d = tempfile.mkdtemp(dir=TMP)
    try: yield d
    finally: shutil.rmtree(d, ignore_errors=True)

def base_opts(workdir, for_info=False):
    yt_args = {'skip': ['translated_subs']}
    if YT_CLIENTS:
        yt_args['player_client'] = YT_CLIENTS
    o = {
        'quiet': not YT_DEBUG, 'no_warnings': not YT_DEBUG, 'verbose': YT_DEBUG,
        'no_color': True, 'noplaylist': True, 'geo_bypass': True,
        'cachedir': YDL_CACHE,
        'nocheckcertificate': True,
        'retries': 3 if for_info else 5,
        'fragment_retries': 3 if for_info else 5,
        'extractor_retries': 2,
        'file_access_retries': 3,
        'socket_timeout': 10 if for_info else 15,
        'buffersize': 65536,
        'js_runtimes': {'deno': {}, 'node': {}},
        'remote_components': ['ejs:github'],
        'source_address': '0.0.0.0',
        'extractor_args': {'youtube': yt_args},
    }
    if FFMPEG:
        o['ffmpeg_location'] = FFMPEG
    if COOKIE_SRC:
        c = os.path.join(workdir, 'cookies.txt')
        shutil.copyfile(COOKIE_SRC, c)
        o['cookiefile'] = c
    elif os.environ.get('COOKIES_BROWSER'):
        o['cookiesfrombrowser'] = (os.environ['COOKIES_BROWSER'],)
    return o

# ---- Isolated Social Resolver & Public Embed Fallback (IG / FB / X) --------------------
class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

_NO_REDIRECT_OPENER = build_opener(_NoRedirect())

def _is_allowed_social_host(url):
    try:
        host = (urlparse(url).hostname or '').lower()
        return any(host == s or host.endswith('.' + s) for s in ALLOWED_REDIRECT_SUFFIXES)
    except Exception:
        return False

def _is_ig_cdn(url):
    try:
        host = (urlparse(url).hostname or '').lower()
        return host.endswith('.cdninstagram.com') or host.endswith('.fbcdn.net')
    except Exception:
        return False

def _extract_ig_target(u):
    if not u:
        return None
    parsed = urlparse(u)
    if 'instagram.com' in (parsed.netloc or '') and '/accounts/login' in (parsed.path or ''):
        nxt = unquote(parse_qs(parsed.query).get('next', [''])[0])
        if nxt.startswith('/'):
            nxt = f'https://www.instagram.com{nxt}'
        if nxt.startswith('http'):
            u = nxt
    m = re.search(r'https?://(?:www\.|m\.)?instagram\.com/(reel|reels|p|tv)/([\w-]+)', u, re.I)
    if m:
        kind = 'reel' if m.group(1).lower() in ('reel', 'reels') else m.group(1).lower()
        return f'https://www.instagram.com/{kind}/{m.group(2)}/'
    return None

def resolve_social_url(url):
    """Step-by-step redirect check: Hop 1 par hi real Instagram /reel/ ya /p/ URL nikal leta hai."""
    if not re.search(r'(?:instagram\.com/share/|instagr\.am/|fb\.watch/)', url, re.I):
        return url
    cur = url
    for _ in range(5):
        hit = _extract_ig_target(cur)
        if hit:
            return hit
        if not _is_allowed_social_host(cur):
            break
        loc = None
        try:
            req = Request(cur, headers={'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9'})
            with _NO_REDIRECT_OPENER.open(req, timeout=6) as r:
                loc = r.headers.get('Location') or r.geturl()
        except HTTPError as he:
            loc = he.headers.get('Location') if he.headers else None
        except Exception:
            break
        if not loc:
            break
        if loc.startswith('/'):
            p = urlparse(cur)
            loc = f'{p.scheme}://{p.netloc}{loc}'
        hit = _extract_ig_target(loc)
        if hit:
            return hit
        if loc == cur or not _is_allowed_social_host(loc):
            break
        cur = loc
    return cur

def ig_public_embed_info(target_url):
    """Public Instagram embed page se direct video fallback (sirf public Reels/posts ke liye)."""
    m = re.search(r'instagram\.com/(reel|p|tv)/([\w-]+)', target_url, re.I)
    if not m:
        return None
    kind, code = m.group(1).lower(), m.group(2)
    embed_url = f'https://www.instagram.com/{kind}/{code}/embed/captioned/'
    raw = http_get_bytes(embed_url, timeout=6).decode('utf-8', errors='ignore')

    vid_m = re.search(r'video_url\\?"\s*:\s*\\?"(https?://[^"\\]+|https?:\\+/\\+/[^"]+?)\\?"', raw)
    if not vid_m:
        return None
    v_url = vid_m.group(1).replace('\\\\/', '/').replace('\\/', '/')
    v_url = re.sub(r'\\+u0026', '&', v_url)
    v_url = html.unescape(v_url).rstrip('\\')
    if not _is_ig_cdn(v_url):
        return None

    thumb = ''
    th_m = re.search(r'display_url\\?"\s*:\s*\\?"(https?://[^"\\]+|https?:\\+/\\+/[^"]+?)\\?"', raw)
    if th_m:
        t_u = th_m.group(1).replace('\\\\/', '/').replace('\\/', '/')
        t_u = re.sub(r'\\+u0026', '&', t_u)
        t_u = html.unescape(t_u).rstrip('\\')
        if _is_ig_cdn(t_u):
            thumb = t_u

    cap_m = re.search(r'class="CaptionUsername"[^>]*>([^<]+)<', raw)
    author = html.unescape(cap_m.group(1)).strip() if cap_m else 'Instagram'
    return {
        'title': f'{author} — Instagram {kind.title()}',
        'channel': author,
        'thumb': thumb,
        'direct_url': v_url,
    }

def social_opts(workdir=None, for_info=False, platform_key=''):
    """Isolated options for Instagram / Facebook / X — never touches YouTube cookies."""
    o = {
        'quiet': not YT_DEBUG, 'no_warnings': not YT_DEBUG, 'verbose': YT_DEBUG,
        'no_color': True, 'noplaylist': True, 'geo_bypass': True,
        'cachedir': YDL_CACHE,
        'nocheckcertificate': True,
        'retries': 2 if for_info else 4,
        'fragment_retries': 3 if for_info else 5,
        'extractor_retries': 2,
        'socket_timeout': 12 if for_info else 15,
        'buffersize': 65536,
        'http_headers': {'User-Agent': UA},
        'source_address': '0.0.0.0',
    }
    if FFMPEG:
        o['ffmpeg_location'] = FFMPEG
    if platform_key == 'instagram' and IG_COOKIE_SRC and workdir:
        c = os.path.join(workdir, 'ig_cookies.txt')
        shutil.copyfile(IG_COOKIE_SRC, c)
        o['cookiefile'] = c
    return o

# ---- Singleflight TTL Cache (Prevents duplicate concurrent fetches) --------------------
def cached(key, fn, ttl=900):
    now = time.time()
    waiter = None
    with LOCK:
        hit = CACHE.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
        waiter = INFLIGHT.get(key)
        if waiter is None:
            flight = {'ev': threading.Event(), 'val': None, 'err': None}
            INFLIGHT[key] = flight
        else:
            flight = waiter

    if waiter is not None:
        flight['ev'].wait(timeout=35.0)
        if flight['err'] is not None:
            raise flight['err']
        if flight['val'] is not None:
            return flight['val']
        return fn()

    try:
        val = fn()
        with LOCK:
            CACHE[key] = (time.time(), val)
            if len(CACHE) > 180:
                for k in sorted(CACHE, key=lambda k: CACHE[k][0])[:50]:
                    CACHE.pop(k, None)
            flight['val'] = val
            INFLIGHT.pop(key, None)
            flight['ev'].set()
        return val
    except Exception as ex:
        with LOCK:
            flight['err'] = ex
            INFLIGHT.pop(key, None)
            flight['ev'].set()
        raise

def client_ip():
    return (request.headers.get('X-Forwarded-For') or request.remote_addr or '').split(',')[0].strip()

def notify_job(j, force=False, **kw):
    now = time.time()
    with j['cond']:
        if kw:
            j.update(kw)
        j['updated'] = now
        if force or (now - j['last_push'] >= 0.08):
            j['seq'] += 1
            j['last_push'] = now
            j['cond'].notify_all()

def notify_queued():
    with LOCK:
        queued = [x for x in JOBS.values() if x['state'] == 'queued']
    for qj in queued:
        notify_job(qj, force=True)

def job_snapshot(j):
    with LOCK:
        ahead = sum(1 for x in JOBS.values() if x['state'] == 'queued' and x['created'] < j['created']) if j['state'] == 'queued' else 0
    return {
        'seq': j['seq'],
        'state': j['state'],
        'stage': j['stage'],
        'percent': j['percent'],
        'status': j['status'],
        'detail': j['detail'],
        'speed': j['speed'],
        'speed_bps': j['speed_bps'],
        'eta': j['eta'],
        'name': j['name'],
        'size': j['size'],
        'error': j['error'],
        'mb_done': j['mb_done'],
        'mb_total': j['mb_total'],
        'note': j['note'],
        'ahead': ahead,
    }

def wipe(jid, only_idle=False):
    with LOCK:
        j = JOBS.get(jid)
        if only_idle and j and j['conns'] > 0:
            return
        j = JOBS.pop(jid, None)
    if j:
        with j['cond']:
            j['seq'] += 1
            j['cond'].notify_all()
    shutil.rmtree(os.path.join(TMP, jid), ignore_errors=True)

def res_of(f):
    m = re.match(r'(\d{3,4})p', f.get('format_note') or '')
    if m: return int(m.group(1))
    w, h = f.get('width'), f.get('height')
    return min(w, h) if w and h else (h or 0)

# ---- CHAPTER PARSER & MULTI-AUDIO TRACK EXTRACTOR (Zero Extra Latency) -----------------
def parse_chapters_from_desc(desc, total_secs=0):
    if not desc:
        return []
    found = []
    for raw_line in str(desc).splitlines():
        m = CHAPTER_LINE_RE.match(raw_line)
        if not m:
            continue
        sec = parse_dur_str(m.group(1))
        title = re.sub(r'\s+', ' ', m.group(2)).strip(' -–—|:')[:80]
        if not title:
            continue
        if total_secs and sec >= total_secs:
            continue
        if found and sec <= found[-1]['start']:
            continue
        found.append({'start': sec, 'title': title})
        if len(found) >= 60:
            break
    if len(found) < 2 or found[0]['start'] > 10:
        return []
    out = []
    for idx, ch in enumerate(found):
        nxt = found[idx + 1]['start'] if idx + 1 < len(found) else (total_secs or ch['start'] + 30)
        out.append({'start': ch['start'], 'end': max(ch['start'] + 1, int(nxt)), 'title': ch['title']})
    return out

def normalize_chapters(raw_chapters, desc='', total_secs=0):
    if isinstance(raw_chapters, list) and len(raw_chapters) >= 2:
        out = []
        for c in raw_chapters[:60]:
            if not isinstance(c, dict):
                continue
            st = int(c.get('start_time') or 0)
            en = int(c.get('end_time') or total_secs or (st + 30))
            title = str(c.get('title') or '').strip()[:80]
            if title and en > st:
                out.append({'start': st, 'end': en, 'title': title})
        if len(out) >= 2:
            return out
    return parse_chapters_from_desc(desc, total_secs)

def extract_audio_tracks(fm, from_innertube=False):
    """Detects multiple dubbed/language audio tracks without adding any extra network calls."""
    tracks = {}
    for f in fm:
        if f.get('vcodec') not in (None, 'none') or f.get('acodec') in (None, 'none'):
            continue
        if f.get('protocol') in ('m3u8', 'm3u8_native'):
            continue
        lang = str(f.get('language') or '').strip()
        disp = str(f.get('_audio_label') or '').strip()
        if not lang and not disp:
            continue
        base_code = lang.split('.')[0].strip() if lang else ''
        key = (base_code or disp).lower()
        is_def = bool(f.get('_default_audio', False))
        not_drc = 0 if (f.get('_is_drc') or 'drc' in str(f.get('format_id') or '').lower()) else 1
        ac = str(f.get('acodec') or '').lower()
        is_aac = 1 if (f.get('ext') == 'm4a' or ac.startswith('mp4a') or 'aac' in ac) else 0
        abr = float(f.get('abr') or f.get('tbr') or 0)
        score = (not_drc, is_aac, abr)

        if from_innertube and base_code and re.fullmatch(r'[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,4})?', base_code):
            tid = f'lang:{base_code}'
        else:
            tid = str(f.get('format_id') or '')
        if not tid or not AUDIO_ID_RE.match(tid):
            continue

        prev = tracks.get(key)
        if not prev or score > prev['score']:
            label = disp or base_code.upper()
            if is_def and 'original' not in label.lower() and 'default' not in label.lower():
                label = f'{label} (Original)'
            tracks[key] = {
                'id': tid,
                'lang': base_code,
                'label': label,
                'default': is_def,
                'score': score,
            }
    if len(tracks) <= 1:
        return []
    ordered = sorted(tracks.values(), key=lambda t: (0 if t['default'] else 1, t['label'].lower()))
    return [{'id': t['id'], 'lang': t['lang'], 'label': t['label'], 'default': t['default']} for t in ordered[:20]]

# ---- EXACT STREAM PICKER & BYTE CALCULATOR ---------------------------------------------
def stream_bytes(f, secs):
    if not f:
        return None, False
    fs = f.get('filesize')
    if fs and fs > 0:
        return int(fs), True
    fa = f.get('filesize_approx')
    if fa and fa > 0:
        return int(fa), False
    br = f.get('vbr') or f.get('abr') or f.get('tbr')
    if br and br > 0 and secs > 0:
        return int(br * 125 * secs), False
    return None, False

def pick_best_audio(fm):
    a_fmts = [
        f for f in fm
        if f.get('vcodec') in (None, 'none')
        and f.get('acodec') not in (None, 'none')
        and f.get('protocol') not in ('m3u8', 'm3u8_native')
    ]
    if not a_fmts:
        a_fmts = [f for f in fm if f.get('vcodec') in (None, 'none') and f.get('acodec') not in (None, 'none')]
    if not a_fmts:
        return None
    def score(f):
        ac = str(f.get('acodec') or '').lower()
        ext = str(f.get('ext') or '').lower()
        fid = str(f.get('format_id') or '').lower()
        is_default = 1 if f.get('_default_audio', True) else 0
        not_drc = 0 if (f.get('_is_drc') or 'drc' in fid) else 1
        is_aac = (ext == 'm4a') or ac.startswith('mp4a') or ('aac' in ac)
        has_exact = 1 if (f.get('filesize') or 0) > 0 else 0
        abr = float(f.get('abr') or f.get('tbr') or 0)
        return (is_default, not_drc, 1 if is_aac else 0, has_exact, abr)
    return max(a_fmts, key=score)

def pick_best_video(group, height):
    direct = [f for f in group if f.get('protocol') not in ('m3u8', 'm3u8_native')]
    pool = direct or group
    def score(f):
        vc = str(f.get('vcodec') or '').lower()
        is_vp9 = vc.startswith(('vp9', 'vp09'))
        if height <= 1080:
            codec_rank = 3 if vc.startswith('avc1') else (2 if is_vp9 else 1)
        else:
            codec_rank = 3 if is_vp9 else (2 if vc.startswith('av01') else 1)
        is_dash = 1 if f.get('acodec') in (None, 'none') else 0
        has_exact = 1 if (f.get('filesize') or 0) > 0 else 0
        fps = float(f.get('fps') or 30)
        vbr = float(f.get('vbr') or f.get('tbr') or 0)
        return (codec_rank, is_dash, has_exact, fps, vbr)
    return max(pool, key=score)

# ---- PURE-PYTHON ANTI-429 SUBTITLE CONVERTERS, FFMPEG EMBEDDER & GIF ENGINE ------------
def ms_to_srt(ms):
    ms = max(0, int(ms))
    h, r = divmod(ms, 3600000)
    m, r = divmod(r, 60000)
    s, ms = divmod(r, 1000)
    return f'{h:02d}:{m:02d}:{s:02d},{ms:03d}'

def cues_to_srt(cues):
    cleaned = []
    for t0, t1, txt in cues:
        t = re.sub(r'<[^>]+>', '', html.unescape(txt or ''))
        t = re.sub(r'[ \t]+', ' ', t).strip()
        if not t:
            continue
        if cleaned and cleaned[-1][2] == t and t0 <= cleaned[-1][1] + 500:
            cleaned[-1] = (cleaned[-1][0], max(cleaned[-1][1], t1), t)
            continue
        cleaned.append((t0, max(t1, t0 + 350), t))
    if not cleaned:
        return ''
    lines = []
    for idx, (t0, t1, txt) in enumerate(cleaned, 1):
        lines.append(f'{idx}\n{ms_to_srt(t0)} --> {ms_to_srt(t1)}\n{txt}')
    return '\n\n'.join(lines) + '\n'

def json3_to_srt(raw):
    data = json.loads(raw.decode('utf-8', errors='ignore'))
    cues = []
    for ev in data.get('events') or []:
        segs = ev.get('segs')
        if not segs:
            continue
        txt = ''.join(str(s.get('utf8') or '') for s in segs).replace('\n', ' ').strip()
        if not txt:
            continue
        t0 = int(ev.get('tStartMs') or 0)
        dur = int(ev.get('dDurationMs') or 2500)
        cues.append((t0, t0 + max(dur, 400), txt))
    return cues_to_srt(cues)

def xml_to_srt(raw):
    root = ET.fromstring(raw)
    cues = []
    for el in root.findall('.//text') + root.findall('.//p'):
        txt = ''.join(el.itertext()).replace('\n', ' ').strip()
        if not txt:
            continue
        if el.attrib.get('t') is not None:
            t0 = int(float(el.attrib['t']))
            dur = int(float(el.attrib.get('d', 2500)))
        else:
            t0 = int(float(el.attrib.get('start', 0)) * 1000)
            dur = int(float(el.attrib.get('dur', 2.5)) * 1000)
        cues.append((t0, t0 + max(dur, 400), txt))
    return cues_to_srt(cues)

def vtt_to_srt(raw):
    text = raw.decode('utf-8', errors='ignore').replace('\r\n', '\n').replace('\r', '\n')
    cues = []
    for block in re.split(r'\n{2,}', text):
        lines = [ln.strip() for ln in block.split('\n') if ln.strip()]
        if not lines:
            continue
        ts_idx = next((i for i, ln in enumerate(lines) if '-->' in ln), -1)
        if ts_idx < 0:
            continue
        times = VTT_TIME_RE.findall(lines[ts_idx])
        if len(times) < 2:
            continue
        def to_ms(t):
            return (int(t[0] or 0) * 3600 + int(t[1]) * 60 + int(t[2])) * 1000 + int(t[3])
        body = ' '.join(lines[ts_idx + 1:])
        cues.append((to_ms(times[0]), to_ms(times[1]), body))
    return cues_to_srt(cues)

def raw_sub_to_srt(raw, ext=''):
    s = raw.lstrip()
    if ext == 'srt' and s[:1].isdigit() and b'-->' in raw[:120]:
        return raw.decode('utf-8', errors='ignore')
    if ext == 'json3' or s.startswith(b'{'):
        return json3_to_srt(raw)
    if ext in ('srv1', 'srv2', 'srv3', 'ttml', 'xml') or s.startswith(b'<'):
        return xml_to_srt(raw)
    if ext == 'vtt' or b'WEBVTT' in raw[:80] or b'-->' in raw[:400]:
        return vtt_to_srt(raw)
    return ''

def fetch_innertube_caption_url(vid, lang):
    payload = {
        'videoId': vid,
        'context': {
            'client': {
                'clientName': 'ANDROID',
                'clientVersion': '20.10.38',
                'androidSdkVersion': 34,
                'hl': 'en',
                'gl': 'IN',
            }
        },
    }
    data = http_post_json('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', payload, timeout=6)
    tracks = (((data.get('captions') or {}).get('playerCaptionsTracklistRenderer') or {}).get('captionTracks') or [])
    if not tracks:
        return None
    base_lang = lang.split('-')[0].lower()
    def rank(tr):
        code = str(tr.get('languageCode') or '').lower()
        is_asr = tr.get('kind') == 'asr'
        if code == lang.lower():
            return (0 if not is_asr else 1)
        if code.split('-')[0] == base_lang:
            return (2 if not is_asr else 3)
        return 99
    ranked = sorted(tracks, key=rank)
    best = ranked[0]
    if rank(best) >= 99:
        return None
    return best.get('baseUrl')

def download_srt_bytes(vid, lang):
    last_err = None

    with LOCK:
        tracks_hit = CACHE.get('subtracks:' + vid)
    if tracks_hit:
        tracks_map = tracks_hit[1]
        fmts = tracks_map.get(lang) or tracks_map.get(lang.split('-')[0]) or []
        order = {'json3': 0, 'srv1': 1, 'vtt': 2, 'srv3': 3, 'ttml': 4}
        for f in sorted(fmts, key=lambda x: order.get(x.get('ext'), 9)):
            u = f.get('url')
            if not u:
                continue
            try:
                raw = http_get_bytes(u, timeout=6)
                srt = raw_sub_to_srt(raw, f.get('ext') or '')
                if srt.strip():
                    return srt.encode('utf-8')
            except Exception as ex:
                last_err = ex

    try:
        base_url = fetch_innertube_caption_url(vid, lang)
        if base_url:
            for fmt in ('json3', 'srv1', 'vtt'):
                sep = '&' if '?' in base_url else '?'
                try:
                    raw = http_get_bytes(f'{base_url}{sep}fmt={fmt}', timeout=6, extra_headers={'User-Agent': ANDROID_UA})
                    srt = raw_sub_to_srt(raw, fmt)
                    if srt.strip():
                        return srt.encode('utf-8')
                except Exception as ex:
                    last_err = ex
    except Exception as ex:
        last_err = ex

    try:
        with scratch() as d:
            o = {
                **base_opts(d, for_info=True),
                'skip_download': True,
                'writesubtitles': True,
                'writeautomaticsub': True,
                'subtitleslangs': [lang],
                'subtitlesformat': 'json3/vtt/srv1/srt/best',
                'extractor_args': {'youtube': {'player_client': ['android', 'ios', 'web'], 'skip': ['translated_subs']}},
                'outtmpl': f'{d}/sub.%(ext)s',
            }
            with yt_dlp.YoutubeDL(o) as y:
                y.download([f'https://www.youtube.com/watch?v={vid}'])
            files = [f for f in os.listdir(d) if f.lower().endswith(('.srt', '.vtt', '.json3', '.srv1', '.ttml'))]
            if files:
                path = os.path.join(d, files[0])
                ext = os.path.splitext(files[0])[1].lstrip('.').lower()
                with open(path, 'rb') as fp:
                    srt = raw_sub_to_srt(fp.read(), ext)
                if srt.strip():
                    return srt.encode('utf-8')
    except Exception as ex:
        last_err = ex

    if last_err:
        raise last_err
    raise RuntimeError('Subtitle not available for this language.')

def embed_srt_ffmpeg(video_path, srt_bytes, lang, jobdir):
    ffmpeg_bin = FFMPEG or shutil.which('ffmpeg')
    if not ffmpeg_bin or not srt_bytes or not video_path.lower().endswith('.mp4'):
        return False
    srt_path = os.path.join(jobdir, f'sub_{lang}.srt')
    out_path = os.path.join(jobdir, 'muxed_sub.mp4')
    try:
        with open(srt_path, 'wb') as fp:
            fp.write(srt_bytes)
        iso = ISO_LANG.get(lang.split('-')[0].lower(), 'und')
        cmd = [
            ffmpeg_bin, '-y', '-loglevel', 'error',
            '-i', video_path, '-i', srt_path,
            '-map', '0', '-map', '1',
            '-c', 'copy', '-c:s', 'mov_text',
            '-metadata:s:s:0', f'language={iso}',
            out_path,
        ]
        res = subprocess.run(cmd, timeout=90, capture_output=True)
        if res.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
            os.replace(out_path, video_path)
            return True
    except Exception as ex:
        print('EMBED SUB FALLBACK:', clean(ex))
    finally:
        for tmp_f in (srt_path, out_path):
            try:
                if os.path.isfile(tmp_f):
                    os.remove(tmp_f)
            except OSError:
                pass
    return False

def convert_to_gif_ffmpeg(video_path, jobdir, max_sec=20):
    ffmpeg_bin = FFMPEG or shutil.which('ffmpeg')
    if not ffmpeg_bin:
        raise RuntimeError('FFmpeg is required to create Animated GIFs.')
    stem = os.path.splitext(os.path.basename(video_path))[0]
    gif_path = os.path.join(jobdir, f'{stem}.gif')
    vf = 'fps=12,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3'
    cmd = [
        ffmpeg_bin, '-y', '-loglevel', 'error',
        '-i', video_path,
        '-t', str(max(1, min(20, int(max_sec or 10)))),
        '-vf', vf,
        '-loop', '0',
        gif_path,
    ]
    res = subprocess.run(cmd, timeout=120, capture_output=True)
    if res.returncode != 0 or not os.path.isfile(gif_path) or os.path.getsize(gif_path) == 0:
        raise RuntimeError('Could not convert clip to GIF. Try a shorter clip.')
    try:
        os.remove(video_path)
    except OSError:
        pass
    return gif_path

# ---- ULTRA-FAST DIRECT YOUTUBE SEARCH (~300ms) + AUTOCOMPLETE + yt-dlp FALLBACK -------
def yt_text(obj):
    if not isinstance(obj, dict):
        return ''
    if obj.get('simpleText'):
        return str(obj['simpleText'])
    if isinstance(obj.get('runs'), list):
        return ''.join(str(r.get('text') or '') for r in obj['runs'] if isinstance(r, dict))
    return str(obj.get('content') or '')

def fetch_suggestions(q):
    url = f'https://suggestqueries-clients6.youtube.com/complete/search?client=youtube&hl=en&ds=yt&q={quote_plus(q)}'
    raw = http_get_bytes(url, timeout=3.5).decode('utf-8', errors='ignore')
    m = re.search(r'\[.*\]', raw, re.S)
    if not m:
        return []
    arr = json.loads(m.group(0))
    out = []
    if isinstance(arr, list) and len(arr) > 1 and isinstance(arr[1], list):
        for row in arr[1]:
            if isinstance(row, list) and row and isinstance(row[0], str):
                s = row[0].strip()
                if s and s.lower() != q.lower() and s not in out:
                    out.append(s)
    return out[:7]

@app.get('/api/suggest')
def suggest():
    q = str(request.args.get('q') or '').strip()[:100]
    if len(q) < 2:
        return jsonify(suggestions=[])
    try:
        items = cached('sug:' + q.lower(), lambda: fetch_suggestions(q), ttl=1800)
        return jsonify(suggestions=items)
    except Exception:
        return jsonify(suggestions=[])

def fast_yt_search(search_q, limit=12, flt='all'):
    url = f'https://www.youtube.com/results?search_query={quote_plus(search_q)}&sp=EgIQAQ%253D%253D'
    html_txt = http_get_bytes(url, timeout=6).decode('utf-8', errors='ignore')

    data = None
    decoder = json.JSONDecoder()
    for marker in ('var ytInitialData = ', 'window["ytInitialData"] = ', 'ytInitialData = '):
        idx = html_txt.find(marker)
        if idx != -1:
            start = html_txt.find('{', idx + len(marker) - 1)
            if start != -1:
                try:
                    data, _ = decoder.raw_decode(html_txt, start)
                    break
                except Exception:
                    continue
    if not isinstance(data, dict):
        return None

    items = []
    seen = set()
    stack = [data]
    while stack and len(items) < limit:
        node = stack.pop()
        if isinstance(node, list):
            for x in reversed(node):
                if isinstance(x, (dict, list)):
                    stack.append(x)
            continue
        if not isinstance(node, dict):
            continue

        if 'videoRenderer' in node and isinstance(node['videoRenderer'], dict):
            v = node['videoRenderer']
            vid = v.get('videoId') or ''
            if re.fullmatch(r'[\w-]{11}', vid) and vid not in seen:
                dur_str = yt_text(v.get('lengthText'))
                secs = parse_dur_str(dur_str)
                nav = v.get('navigationEndpoint') or {}
                is_short = ('reelWatchEndpoint' in nav) or (0 < secs <= 65)
                if not (flt == 'shorts' and secs > 120):
                    seen.add(vid)
                    ch = yt_text(v.get('ownerText')) or yt_text(v.get('longBylineText')) or yt_text(v.get('shortBylineText'))
                    vw = parse_views_str(yt_text(v.get('viewCountText')) or yt_text(v.get('shortViewCountText')))
                    items.append({
                        'id': vid,
                        'title': yt_text(v.get('title')) or 'Untitled',
                        'channel': ch,
                        'duration': dur_str if secs else '',
                        'seconds': secs,
                        'views': vw,
                        'thumb': f'https://i.ytimg.com/vi/{vid}/hqdefault.jpg',
                        'is_short': is_short,
                    })
            continue

        if 'shortsLockupViewModel' in node and isinstance(node['shortsLockupViewModel'], dict):
            sh = node['shortsLockupViewModel']
            vid = (((sh.get('onTap') or {}).get('innertubeCommand') or {}).get('reelWatchEndpoint') or {}).get('videoId') or ''
            if re.fullmatch(r'[\w-]{11}', vid) and vid not in seen:
                meta = sh.get('overlayMetadata') or {}
                seen.add(vid)
                items.append({
                    'id': vid,
                    'title': yt_text(meta.get('primaryText')) or 'YouTube Short',
                    'channel': '',
                    'duration': '',
                    'seconds': 0,
                    'views': parse_views_str(yt_text(meta.get('secondaryText'))),
                    'thumb': f'https://i.ytimg.com/vi/{vid}/hqdefault.jpg',
                    'is_short': True,
                })
            continue

        for val in reversed(list(node.values())):
            if isinstance(val, (dict, list)):
                stack.append(val)

    return items

def ytdlp_yt_search(search_q, limit=12, flt='all'):
    with scratch() as d:
        o = {
            **base_opts(d, for_info=True),
            'noplaylist': False,
            'extract_flat': 'in_playlist',
            'skip_download': True,
            'ignoreerrors': True,
        }
        with yt_dlp.YoutubeDL(o) as y:
            res = y.extract_info(f'ytsearch{limit}:{search_q}', download=False)

    items = []
    seen = set()
    for e in (res or {}).get('entries') or []:
        if not e:
            continue
        vid = e.get('id') or ''
        if not re.fullmatch(r'[\w-]{11}', vid) or vid in seen:
            continue
        if e.get('_type') == 'playlist' or e.get('ie_key') == 'YoutubeTab':
            continue
        secs = int(e.get('duration') or 0)
        url_str = str(e.get('url') or '')
        is_short = ('/shorts/' in url_str) or (0 < secs <= 65)
        if flt == 'shorts' and secs > 120:
            continue
        seen.add(vid)
        items.append({
            'id': vid,
            'title': e.get('title') or 'Untitled',
            'channel': e.get('channel') or e.get('uploader') or '',
            'duration': fmt_dur(secs) if secs else '',
            'seconds': secs,
            'views': e.get('view_count'),
            'thumb': f'https://i.ytimg.com/vi/{vid}/hqdefault.jpg',
            'is_short': is_short,
        })
    return items

def search_youtube(query, limit=12, flt='all'):
    q = query.strip()
    ql = q.lower()
    search_q = q
    if flt == 'songs' and not any(k in ql for k in ('song', 'music', 'audio', 'lyrics', 'remix', 'lofi')):
        search_q = f'{q} song'
    elif flt == 'movies' and not any(k in ql for k in ('movie', 'film', 'trailer', 'cinema')):
        search_q = f'{q} movie'
    elif flt == 'shorts' and 'short' not in ql:
        search_q = f'{q} #shorts'

    items = None
    engine = 'fast'
    try:
        items = fast_yt_search(search_q, limit=max(limit, 18), flt=flt)
    except Exception as ex:
        print('FAST SEARCH FALLBACK:', clean(ex))
        items = None

    if not items or len(items) < min(limit, 5):
        engine = 'yt-dlp'
        items = ytdlp_yt_search(search_q, limit=limit, flt=flt)

    sliced = items[:limit]
    return {
        'status': 'success',
        'query': q,
        'filter': flt,
        'items': sliced,
        'has_more': (len(items) > limit or len(sliced) >= min(limit, 8)) and limit < 30,
        'engine': engine,
    }

@app.post('/api/search')
def search():
    d = request.get_json(silent=True) or {}
    q = str(d.get('q') or '').strip()[:120]
    if len(q) < 2:
        return jsonify(status='error', message='Type at least 2 characters to search.'), 400
    flt = d.get('filter') if d.get('filter') in ('all', 'songs', 'movies', 'shorts') else 'all'
    try:
        limit = max(6, min(30, int(d.get('limit', 12))))
    except (TypeError, ValueError):
        limit = 12
    key = f's:{flt}:{q.lower()}:{limit}'
    try:
        return jsonify(cached(key, lambda: search_youtube(q, limit, flt), ttl=900))
    except Exception as e:
        print('SEARCH ERROR:', clean(e))
        return jsonify(status='error', message=friendly(e)), 400

# ---- ULTRA-FAST PREVIEW (<180ms via YouTube oEmbed) ------------------------------------
def quick_summary(vid):
    with LOCK:
        full = CACHE.get('v:' + vid)
        if full and time.time() - full[0] < 900:
            return {**full[1], 'quick': False}
    raw = http_get_bytes(
        f'https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={vid}&format=json',
        timeout=3.5,
    )
    d = json.loads(raw.decode('utf-8'))
    return dict(
        status='success', quick=True, vid=vid,
        title=d.get('title') or 'YouTube Video',
        channel=d.get('author_name') or '',
        thumb=f'https://i.ytimg.com/vi/{vid}/hqdefault.jpg',
        thumbnail=f'https://i.ytimg.com/vi/{vid}/maxresdefault.jpg',
    )

@app.post('/api/quick')
def quick():
    vid, _ = parse((request.get_json(silent=True) or {}).get('url'))
    if not vid: return jsonify(status='error', message='Invalid YouTube link.'), 400
    try: return jsonify(cached('q:' + vid, lambda: quick_summary(vid), ttl=900))
    except Exception:
        return jsonify(
            status='success', quick=True, vid=vid, title='Loading video details...', channel='',
            thumb=f'https://i.ytimg.com/vi/{vid}/hqdefault.jpg',
            thumbnail=f'https://i.ytimg.com/vi/{vid}/maxresdefault.jpg',
        )

# ---- 1-CLICK HD THUMBNAIL DOWNLOAD -----------------------------------------------------
@app.get('/api/thumb/<vid>')
def get_thumb(vid):
    if not re.fullmatch(r'[\w-]{11}', vid or ''):
        abort(400)
    for variant in ('maxresdefault', 'sddefault', 'hqdefault'):
        url = f'https://i.ytimg.com/vi/{vid}/{variant}.jpg'
        try:
            data = http_get_bytes(url, timeout=4.5)
            if len(data) > 4000:
                resp = Response(data, mimetype='image/jpeg')
                resp.headers['Content-Disposition'] = f'attachment; filename="vidgo_{vid}_{variant}.jpg"'
                resp.headers['Cache-Control'] = 'public, max-age=3600'
                return resp
        except Exception:
            continue
    abort(404)

# ---- 1-CLICK ANTI-429 SUBTITLE (.SRT) DOWNLOAD -----------------------------------------
@app.get('/api/subtitle/<vid>/<lang>')
def get_subtitle(vid, lang):
    if not re.fullmatch(r'[\w-]{11}', vid or ''):
        return jsonify(status='error', message='Invalid video ID.'), 400
    lang = re.sub(r'[^\w-]', '', lang or '')[:12]
    if not lang:
        return jsonify(status='error', message='Invalid subtitle language.'), 400
    try:
        raw_srt = cached(f'srt:{vid}:{lang}', lambda: download_srt_bytes(vid, lang), ttl=1800)
        resp = Response(raw_srt, mimetype='text/plain; charset=utf-8')
        resp.headers['Content-Disposition'] = f'attachment; filename="vidgo_{vid}_{lang}.srt"'
        resp.headers['Cache-Control'] = 'no-store'
        return resp
    except Exception as e:
        print('SUBTITLE ERROR:', clean(e))
        code = 429 if ('429' in str(e) or 'too many requests' in str(e).lower()) else 400
        return jsonify(status='error', message=friendly(e)), code

# ---- 0.4s INSTANT EXACT MB ENGINE + ISOLATED SOCIAL METADATA ---------------------------
def build_summary_payload(vid, meta, fm, manual_subs, auto_subs, strict_only_exact=False, engine='fast',
                          chapters=None, audio_tracks=None, is_social=False, platform=''):
    secs = int(meta.get('seconds') or 0)
    af = pick_best_audio(fm)
    a_bytes, a_exact = stream_bytes(af, secs)
    a_id = str(af.get('format_id')) if af and af.get('format_id') else None

    groups = {}
    for f in fm:
        if f.get('vcodec') not in (None, 'none') and res_of(f):
            groups.setdefault(res_of(f), []).append(f)

    keys = [r for r in groups if r in STD_RES] or list(groups)
    options = []
    for r in sorted(keys, reverse=True):
        if r > MAX_HEIGHT:
            continue
        vf = pick_best_video(groups[r], r)
        v_bytes, v_exact = stream_bytes(vf, secs)
        v_id = str(vf.get('format_id')) if vf and vf.get('format_id') else None
        is_muxed = vf and vf.get('acodec') not in (None, 'none')

        if is_muxed:
            tot_bytes = v_bytes
            exact = v_exact
            fmt_id = v_id
        else:
            if v_bytes and a_bytes:
                tot_bytes = int((v_bytes + a_bytes) * 1.004)
                exact = v_exact and a_exact
            elif v_bytes:
                tot_bytes = v_bytes
                exact = False
            else:
                tot_bytes = None
                exact = False
            fmt_id = f'{v_id}+{a_id}' if (v_id and a_id) else v_id

        vc = str((vf or {}).get('vcodec') or '').lower()
        codec_lbl = 'H.264' if vc.startswith('avc1') else ('VP9' if vc.startswith(('vp9', 'vp09')) else ('AV1' if vc.startswith('av01') else ''))
        mb_val = round(tot_bytes / 1048576, 1) if tot_bytes else None

        if strict_only_exact and not exact:
            mb_val = None

        options.append({
            'v': r,
            'mb': mb_val,
            'exact': bool(exact and tot_bytes),
            'fmt_id': fmt_id,
            'codec': codec_lbl,
        })

    if is_social and not options:
        best_any = max(fm, key=lambda x: (x.get('filesize') or x.get('tbr') or 0), default=None)
        b_bytes, b_exact = stream_bytes(best_any, secs)
        options.append({
            'v': 720,
            'mb': round(b_bytes / 1048576, 1) if b_bytes else None,
            'exact': bool(b_exact and b_bytes),
            'fmt_id': None,
            'codec': 'MP4',
        })

    audio_mb = round(a_bytes / 1048576, 1) if a_bytes else None
    if strict_only_exact and not a_exact:
        audio_mb = None

    needs_exact = bool(
        strict_only_exact
        and (any(not o['exact'] for o in options) or (not a_exact))
    )

    subs_list = [] if is_social else (sorted(manual_subs)[:20] + [l for l in ('en', 'hi') if l in auto_subs and l not in manual_subs])
    print(f'INFO ({engine}) {vid}: heights = {[(o["v"], o["mb"], "exact" if o["exact"] else "wait") for o in options]}')
    return dict(
        status='success', quick=False, vid=vid, engine=engine, needs_exact=needs_exact,
        isSocial=is_social, platform=platform,
        title=meta.get('title') or 'Untitled',
        channel=meta.get('channel') or '',
        views=meta.get('views'),
        date=meta.get('date') or '',
        thumb=meta.get('thumb') or ('' if is_social else f'https://i.ytimg.com/vi/{vid}/hqdefault.jpg'),
        thumbnail=meta.get('thumbnail') or ('' if is_social else f'https://i.ytimg.com/vi/{vid}/maxresdefault.jpg'),
        seconds=secs, duration=fmt_dur(secs) if secs else '', options=options,
        audio_size=audio_mb,
        audio_exact=bool(a_exact and a_bytes),
        audio_id=a_id,
        audio_tracks=audio_tracks or [],
        chapters=chapters or [],
        subs=subs_list,
    )

def parse_innertube_formats(streaming_data):
    raw_fmts = (streaming_data.get('adaptiveFormats') or []) + (streaming_data.get('formats') or [])
    fm = []
    for f in raw_fmts:
        itag = f.get('itag')
        if not itag:
            continue
        mime = str(f.get('mimeType') or '')
        m_type = mime.split(';')[0].strip().lower()
        m_c = CODEC_RE.search(mime)
        codecs = [c.strip().lower() for c in (m_c.group(1).split(',') if m_c else []) if c.strip()]

        if m_type.startswith('video/'):
            if len(codecs) >= 2:
                vcodec, acodec = codecs[0], codecs[1]
            else:
                vcodec, acodec = (codecs[0] if codecs else 'unknown'), 'none'
            ext = 'mp4' if 'mp4' in m_type else ('webm' if 'webm' in m_type else '')
        elif m_type.startswith('audio/'):
            vcodec = 'none'
            acodec = codecs[0] if codecs else 'unknown'
            ext = 'm4a' if 'mp4' in m_type else ('webm' if 'webm' in m_type else '')
        else:
            continue

        cl = f.get('contentLength')
        fsize = int(cl) if cl and str(cl).isdigit() and int(cl) > 0 else None
        kbps = float(f.get('averageBitrate') or f.get('bitrate') or 0) / 1000.0
        at = f.get('audioTrack') or {}
        default_audio = (not at) or bool(at.get('audioIsDefault'))
        at_id = str(at.get('id') or '').split('.')[0].strip()

        fm.append({
            'format_id': str(itag),
            'ext': ext,
            'vcodec': vcodec,
            'acodec': acodec,
            'width': f.get('width'),
            'height': f.get('height'),
            'fps': f.get('fps'),
            'format_note': f.get('qualityLabel') or '',
            'filesize': fsize,
            'filesize_approx': None,
            'tbr': kbps,
            'vbr': kbps if vcodec != 'none' and acodec == 'none' else None,
            'abr': kbps if vcodec == 'none' else None,
            'protocol': 'https',
            'language': at_id,
            '_audio_label': str(at.get('displayName') or '').strip(),
            '_default_audio': default_audio,
            '_is_drc': bool(f.get('isDrc')),
        })
    return fm

def fast_video_summary(vid):
    """Fetches exact streamingData, multi-audio tracks & chapters via YouTube InnerTube (~300-450ms)."""
    for ua, client_ctx in INNERTUBE_PROFILES:
        try:
            payload = {'videoId': vid, 'context': {'client': client_ctx}}
            data = http_post_json(
                'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
                payload,
                timeout=4.5,
                extra_headers={'User-Agent': ua},
            )
            play = data.get('playabilityStatus') or {}
            if play.get('status') != 'OK':
                continue
            vd = data.get('videoDetails') or {}
            secs = int(vd.get('lengthSeconds') or 0)
            if vd.get('isLiveContent') and secs == 0:
                return None

            fm = parse_innertube_formats(data.get('streamingData') or {})
            if not fm:
                continue

            cap_tracks = (((data.get('captions') or {}).get('playerCaptionsTracklistRenderer') or {}).get('captionTracks') or [])
            manual_subs, auto_subs, sub_tracks = set(), set(), {}
            for tr in cap_tracks:
                code = str(tr.get('languageCode') or '').strip()
                base_url = tr.get('baseUrl')
                if not code or not base_url:
                    continue
                sep = '&' if '?' in base_url else '?'
                if tr.get('kind') == 'asr':
                    auto_subs.add(code)
                    sub_tracks.setdefault(code, [
                        {'ext': 'json3', 'url': f'{base_url}{sep}fmt=json3'},
                        {'ext': 'srv1', 'url': f'{base_url}{sep}fmt=srv1'},
                    ])
                else:
                    manual_subs.add(code)
                    sub_tracks[code] = [
                        {'ext': 'json3', 'url': f'{base_url}{sep}fmt=json3'},
                        {'ext': 'srv1', 'url': f'{base_url}{sep}fmt=srv1'},
                    ]
            if sub_tracks:
                with LOCK:
                    CACHE['subtracks:' + vid] = (time.time(), sub_tracks)

            mf = (data.get('microformat') or {}).get('playerMicroformatRenderer') or {}
            raw_date = str(mf.get('publishDate') or mf.get('uploadDate') or '')
            clean_date = re.sub(r'\D', '', raw_date)[:8]
            vw_raw = vd.get('viewCount')
            vw = int(vw_raw) if vw_raw and str(vw_raw).isdigit() else None

            chapters = parse_chapters_from_desc(vd.get('shortDescription') or '', secs)
            audio_tracks = extract_audio_tracks(fm, from_innertube=True)

            meta = {
                'title': vd.get('title') or 'Untitled',
                'channel': vd.get('author') or '',
                'views': vw,
                'date': clean_date,
                'seconds': secs,
                'thumbnail': f'https://i.ytimg.com/vi/{vid}/maxresdefault.jpg',
            }
            summary = build_summary_payload(
                vid, meta, fm, manual_subs, auto_subs,
                strict_only_exact=True, engine='fast',
                chapters=chapters, audio_tracks=audio_tracks,
            )
            if summary['options']:
                return summary
        except Exception as ex:
            print('FAST INFO CLIENT FALLBACK:', clean(ex))
            continue
    return None

def ytdlp_video_summary(vid):
    with scratch() as d:
        with yt_dlp.YoutubeDL({**base_opts(d, for_info=True), 'skip_download': True}) as y:
            i = y.extract_info(f'https://www.youtube.com/watch?v={vid}', download=False)
    fm = i.get('formats') or []

    sub_tracks = {}
    for src in (i.get('automatic_captions') or {}, i.get('subtitles') or {}):
        for k, v in src.items():
            if k != 'live_chat' and isinstance(v, list):
                sub_tracks[k] = v
    if sub_tracks:
        with LOCK:
            CACHE['subtracks:' + vid] = (time.time(), sub_tracks)

    manual = {k for k in (i.get('subtitles') or {}) if k != 'live_chat'}
    auto = set((i.get('automatic_captions') or {}).keys())
    secs = int(i.get('duration') or 0)
    chapters = normalize_chapters(i.get('chapters'), i.get('description') or '', secs)
    audio_tracks = extract_audio_tracks(fm, from_innertube=False)
    meta = {
        'title': i.get('title', 'Untitled'),
        'channel': i.get('uploader'),
        'views': i.get('view_count'),
        'date': i.get('upload_date'),
        'seconds': secs,
        'thumbnail': i.get('thumbnail') or f'https://i.ytimg.com/vi/{vid}/maxresdefault.jpg',
    }
    return build_summary_payload(
        vid, meta, fm, manual, auto,
        strict_only_exact=False, engine='yt-dlp',
        chapters=chapters, audio_tracks=audio_tracks,
    )

def social_summary(social):
    """Isolated metadata extractor for Instagram Reels, Facebook & X/Twitter."""
    target_url = resolve_social_url(social['url'])
    print('SOCIAL RESOLVED:', social['url'], '->', target_url)
    try:
        with scratch() as d:
            with yt_dlp.YoutubeDL({**social_opts(d, for_info=True, platform_key=social['key']), 'skip_download': True}) as y:
                i = y.extract_info(target_url, download=False)
        if i.get('_type') == 'playlist' and i.get('entries'):
            i = next((e for e in i['entries'] if e), i)
        fm = i.get('formats') or []
        secs = int(i.get('duration') or 0)
        thumb = i.get('thumbnail') or ''
        meta = {
            'title': i.get('title') or i.get('description') or f"{social['label']} Video",
            'channel': i.get('uploader') or i.get('channel') or social['label'],
            'views': i.get('view_count'),
            'date': i.get('upload_date') or '',
            'seconds': secs,
            'thumb': thumb,
            'thumbnail': thumb,
        }
        return build_summary_payload(
            social['id'], meta, fm, set(), set(),
            strict_only_exact=False, engine='social',
            is_social=True, platform=social['label'],
        )
    except Exception as ex:
        if social['key'] == 'instagram':
            emb = ig_public_embed_info(target_url)
            if emb:
                with LOCK:
                    CACHE['soc_direct:' + social['id']] = (time.time(), emb['direct_url'])
                meta = {
                    'title': emb['title'],
                    'channel': emb['channel'],
                    'views': None,
                    'date': '',
                    'seconds': 0,
                    'thumb': emb['thumb'],
                    'thumbnail': emb['thumb'],
                }
                return build_summary_payload(
                    social['id'], meta, [], set(), set(),
                    strict_only_exact=False, engine='social-embed',
                    is_social=True, platform=social['label'],
                )
        raise ex

def video_summary(vid):
    fast = fast_video_summary(vid)
    if fast is not None:
        return fast
    return ytdlp_video_summary(vid)

@app.post('/api/info')
def info():
    url = (request.get_json(silent=True) or {}).get('url') or ''
    vid, _ = parse(url)
    if vid:
        try: return jsonify(cached('v:' + vid, lambda: video_summary(vid), ttl=900))
        except Exception as e:
            print('INFO ERROR:', clean(e))
            return jsonify(status='error', message=friendly(e)), 400

    social = parse_social(url)
    if social:
        try: return jsonify(cached('soc:' + social['id'], lambda: social_summary(social), ttl=600))
        except Exception as e:
            print('SOCIAL INFO ERROR:', clean(e))
            return jsonify(status='error', message=friendly(e)), 400

    return jsonify(status='error', message='Paste a valid YouTube, Instagram, Facebook or X link.'), 400

@app.post('/api/info/exact')
def info_exact():
    """Called only when a specific YouTube quality missed exact contentLength in the 0.4s fast pass."""
    vid, _ = parse((request.get_json(silent=True) or {}).get('url'))
    if not vid: return jsonify(status='error', message='Invalid YouTube link.'), 400
    try:
        res = cached('vx:' + vid, lambda: ytdlp_video_summary(vid), ttl=900)
        with LOCK:
            CACHE['v:' + vid] = (time.time(), res)
        return jsonify(res)
    except Exception as e:
        print('EXACT INFO ERROR:', clean(e))
        return jsonify(status='error', message=friendly(e)), 400

# ---- FAST PLAYLIST EXTRACTION ----------------------------------------------------------
def playlist_summary(lst):
    with scratch() as d:
        o = {
            **base_opts(d, for_info=True),
            'noplaylist': False, 'extract_flat': 'in_playlist',
            'skip_download': True, 'playlistend': MAX_PLAYLIST,
        }
        with yt_dlp.YoutubeDL(o) as y:
            i = y.extract_info(f'https://www.youtube.com/playlist?list={lst}', download=False)
    entries = []
    for e in i.get('entries') or []:
        if not e or not re.fullmatch(r'[\w-]{11}', e.get('id') or ''): continue
        if (e.get('title') or '') in ('[Private video]', '[Deleted video]'): continue
        entries.append(dict(
            id=e['id'], title=e.get('title') or e['id'],
            duration=fmt_dur(e['duration']) if e.get('duration') else '',
            thumb=f"https://i.ytimg.com/vi/{e['id']}/default.jpg",
        ))
    return dict(
        status='success', title=i.get('title') or 'Playlist',
        channel=i.get('uploader') or i.get('channel'),
        entries=entries, total=i.get('playlist_count') or len(entries), limit=MAX_PLAYLIST,
    )

@app.post('/api/playlist')
def playlist():
    _, lst = parse((request.get_json(silent=True) or {}).get('url'))
    if not lst: return jsonify(status='error', message='This link has no playlist.'), 400
    try: return jsonify(cached('p:' + lst, lambda: playlist_summary(lst), ttl=900))
    except Exception as e:
        print('PLAYLIST ERROR:', clean(e))
        return jsonify(status='error', message=friendly(e)), 400

# ---- TURBO DOWNLOAD WORKER WITH SMOOTH LIVE PROGRESS, MULTI-AUDIO & GIF ENGINE ---------
def run_job(job, p):
    jobdir = os.path.join(TMP, job['id'])
    is_social = bool(p.get('is_social'))
    is_gif = (p['fmt'] == 'gif')
    state = {
        'n': 0, 'b': 0, 'best': 2.0,
        'streams': 1 if (is_gif or is_social or p['fmt'] != 'mp4') else 2,
        'basic': False,
        'done_files': set(),
    }

    def touch(force=False, **kw):
        notify_job(job, force=force, **kw)

    def hook(h):
        if job['cancel']:
            raise DownloadCancelled('Cancelled')
        info_d = h.get('info_dict') or {}
        if not info_d.get('format_id'):
            return
        fname = str(h.get('filename') or '').lower()
        if fname.endswith(NON_MEDIA_HOOK):
            return

        st = h.get('status')
        if st == 'downloading':
            dl = int(h.get('downloaded_bytes') or 0)
            exact_tot = int(h.get('total_bytes') or 0)
            est_tot = int(h.get('total_bytes_estimate') or 0)
            tot = exact_tot or est_tot
            frag_i, frag_n = int(h.get('fragment_index') or 0), int(h.get('fragment_count') or 0)

            if dl > 0 and tot > 0:
                eff_tot = tot
                if not exact_tot and job['est'] and state['n'] == 0 and p['fmt'] == 'mp4':
                    eff_tot = max(tot, int(job['est'] * 0.80 * 1048576))
                frac = min(dl / eff_tot, 0.99)
            elif frag_n >= 2 and frag_i > 0:
                frac = min(max(frag_i - 1, 0) / frag_n, 0.99)
            elif dl > 0 and job['est']:
                frac = min(dl / max(int(job['est'] * 1048576), 1), 0.95)
            else:
                frac = 0.0

            vcodec, acodec = info_d.get('vcodec'), info_d.get('acodec')
            fid_str = str(info_d.get('format_id') or '')
            req_fmts = info_d.get('requested_formats') or []
            turbo_tag = ' · Turbo' if p['turbo'] else ''

            if is_gif:
                state['streams'] = 1
                stage = 'video'
                status_txt = 'Downloading clip for GIF'
                detail = f'Preparing animated GIF{turbo_tag}'
                raw_pct = 3.0 + frac * 70.0
            elif p['fmt'] == 'mp4':
                is_dash_pair = (len(req_fmts) > 1) or ('+' in fid_str) or ('+' in str(p.get('fmt_id') or ''))
                is_muxed = state['basic'] or (
                    not is_dash_pair
                    and vcodec not in (None, 'none')
                    and acodec not in (None, 'none')
                )
                if is_muxed:
                    state['streams'] = 1
                    stage = 'video'
                    res_h = info_d.get('height') or p['q']
                    status_txt = f'Downloading video ({res_h}p)'
                    detail = f'Single stream{turbo_tag}'
                    raw_pct = 3.0 + frac * 88.0
                else:
                    state['streams'] = 2
                    if state['n'] == 0:
                        raw_pct = 3.0 + frac * 74.0
                    else:
                        raw_pct = 78.0 + frac * 12.0
                    detail = f'Stream {min(state["n"] + 1, 2)} of 2{turbo_tag}'
                    if vcodec in (None, 'none'):
                        stage = 'audio'
                        status_txt = 'Downloading audio track'
                    else:
                        stage = 'video'
                        res_h = info_d.get('height') or p['q']
                        status_txt = f'Downloading video ({res_h}p)'
            else:
                state['streams'] = 1
                stage = 'audio'
                status_txt = f"Downloading {p['fmt'].upper()} audio"
                detail = (f"{p['abr']} kbps" if p['fmt'] == 'mp3' else 'Original quality') + turbo_tag
                raw_pct = 3.0 + frac * 72.0

            state['best'] = max(state['best'], min(raw_pct, 90.0))
            mb_done = (state['b'] + dl) / 1048576
            if tot > 0:
                known_tot = (state['b'] + tot) / 1048576
                mb_total = max(job['est'] or 0, known_tot) if (state['streams'] == 2 and state['n'] == 0) else known_tot
            else:
                mb_total = max(job['est'] or 0, mb_done) if job['est'] else None

            raw_bps = float(h.get('speed') or 0)
            spd = fmt_speed(raw_bps) or clean(h.get('_speed_str'))
            eta = fmt_eta(h.get('eta')) or clean(h.get('_eta_str'))
            if spd.lower() in ('unknown', 'n/a'): spd = ''
            if eta.lower() in ('unknown', 'n/a'): eta = ''

            stage_changed = (job['stage'] != stage)
            touch(
                force=stage_changed,
                stage=stage,
                percent=round(state['best'], 1),
                status=status_txt,
                detail=detail,
                speed=spd,
                speed_bps=round(raw_bps, 1),
                eta=eta,
                mb_done=round(mb_done, 1),
                mb_total=round(mb_total, 1) if mb_total else None,
            )
        elif st == 'finished':
            key = fname or f'stream_{state["n"]}'
            if key in state['done_files']:
                return
            state['done_files'].add(key)
            state['n'] += 1
            state['b'] += int(h.get('total_bytes') or h.get('downloaded_bytes') or 0)
            if state['n'] >= state['streams']:
                target = 78.0 if is_gif else (91.0 if p['fmt'] == 'mp4' else 76.0)
                state['best'] = max(state['best'], target)
                touch(force=True, stage='merge', percent=round(state['best'], 1),
                      status='Processing with FFmpeg', detail='Preparing file', speed='', speed_bps=0, eta='')
            else:
                state['best'] = max(state['best'], 78.0)
                touch(force=True, stage='audio', percent=round(state['best'], 1),
                      status='Video ready, fetching audio', detail='Stream 2 of 2', speed='', speed_bps=0, eta='')

    def pp_hook(d):
        if job['cancel']:
            raise DownloadCancelled('Cancelled')
        pp = d.get('postprocessor') or ''
        st = d.get('status')
        if st == 'started':
            if 'SponsorBlock' in pp or 'ModifyChapters' in pp:
                msg, det, target = 'Cutting sponsor segments', 'SponsorBlock', 93.0
            elif 'Merger' in pp:
                msg, det, target = 'Merging video & audio', 'FFmpeg fast-mux', 94.0
            elif 'ExtractAudio' in pp:
                msg, det, target = f"Converting to {p['fmt'].upper()}", 'FFmpeg', 84.0
            elif 'Thumbnail' in pp:
                msg, det, target = 'Adding cover art', 'Metadata', 93.0
            elif 'Metadata' in pp:
                msg, det, target = 'Writing media tags', 'Metadata', 96.0
            else:
                msg, det, target = 'Finalizing file', 'Processing', 95.0
            state['best'] = max(state['best'], target)
            touch(force=True, stage='merge', percent=round(state['best'], 1),
                  status=msg, detail=det, speed='', speed_bps=0, eta='')
        elif st == 'finished':
            state['best'] = min(98.0, max(state['best'], 96.0))
            touch(force=True, stage='merge', percent=round(state['best'], 1),
                  status='Finalizing file', detail='Almost ready', speed='', speed_bps=0, eta='')

    def audio_selector(aid):
        if not aid:
            return None
        if aid.startswith('lang:'):
            code = aid[5:]
            return f'bestaudio[language^={code}][ext=m4a]/bestaudio[language^={code}]'
        return aid

    def build(extras, basic, use_lock=True):
        o = social_opts(jobdir, for_info=False, platform_key=p.get('social_key', '')) if is_social else base_opts(jobdir, for_info=False)
        frags = (6 if IS_RENDER else 12) if p['turbo'] else (4 if IS_RENDER else 6)
        o.update(
            outtmpl=f'{jobdir}/%(title).80s.%(ext)s',
            restrictfilenames=False,
            windowsfilenames=True,
            progress_hooks=[hook],
            postprocessor_hooks=[pp_hook],
            concurrent_fragment_downloads=frags,
        )
        if p['turbo'] and not p['clip'] and not is_social:
            o['http_chunk_size'] = 4194304
        if IS_RENDER: o['postprocessor_args'] = {'ffmpeg': ['-threads', '2']}
        if MAX_MB: o['max_filesize'] = MAX_MB * 1048576
        pps = []

        if is_gif:
            o['format'] = 'bv*[height<=720]/b[height<=720]/b'
        elif p['fmt'] == 'mp4':
            if basic or p.get('direct_url'):
                o['format'] = 'b'
            else:
                codec = 'vcodec:h264' if (p['q'] <= 1080 or p.get('preset') == 'status') else 'vcodec:vp9'
                custom_a = audio_selector(p.get('user_audio_id')) if (use_lock and not is_social) else None
                locked = p.get('fmt_id') if (use_lock and not custom_a) else None
                if custom_a:
                    o.update(
                        format=f"bv*[height<={p['q']}]+({custom_a})/bv*+({custom_a})/bv*+ba/b",
                        format_sort=[f"res:{p['q']}", codec, 'acodec:aac'],
                    )
                else:
                    o.update(
                        format=f'{locked}/bv*+ba/b' if locked else 'bv*+ba/b',
                        format_sort=[f"res:{p['q']}", codec, 'acodec:aac'],
                    )
            o['merge_output_format'] = 'mp4'
        else:
            custom_a = audio_selector(p.get('user_audio_id') or p.get('audio_id')) if (use_lock and not is_social) else None
            o['format'] = f'{custom_a}/bestaudio[ext=m4a]/bestaudio/best' if custom_a else 'bestaudio[ext=m4a]/bestaudio/best'
            pps.append({'key': 'FFmpegExtractAudio', 'preferredcodec': p['fmt'], 'preferredquality': p['abr']})
            if extras and p['cover']:
                o['writethumbnail'] = True
                pps = ([{'key': 'FFmpegThumbnailsConvertor', 'format': 'jpg', 'when': 'before_dl'}] + pps +
                       [{'key': 'FFmpegMetadata', 'add_metadata': True}, {'key': 'EmbedThumbnail'}])

        if extras and p['sponsorblock'] and not p['clip'] and not is_social and not is_gif:
            pps.append({'key': 'SponsorBlock', 'categories': SPONSOR_CATS, 'when': 'after_filter'})
            pps.append({'key': 'ModifyChapters', 'remove_sponsor_segments': SPONSOR_CATS})
        o['postprocessors'] = pps
        if p['limit']: o['ratelimit'] = p['limit']
        if p['clip']: o.update(download_ranges=download_range_func(None, [p['clip']]), force_keyframes_at_cuts=True)
        return o

    def run(extras, basic, use_lock=True):
        state.update(
            n=0, b=0, best=2.0,
            streams=1 if (basic or is_gif or is_social or p['fmt'] != 'mp4') else 2,
            basic=basic,
            done_files=set(),
        )
        target = p.get('direct_url') or (resolve_social_url(p['target_url']) if is_social else p['target_url'])
        with yt_dlp.YoutubeDL(build(extras, basic, use_lock)) as y:
            y.download([target])

    plan = [(True, False, True)]
    if p['cover'] or p['sponsorblock']:
        plan.append((False, False, True))
    if p.get('fmt_id') or p.get('audio_id') or p.get('user_audio_id'):
        plan.append((False, False, False))
    if p['fmt'] in ('mp4', 'gif'):
        plan.append((False, True, False))

    with SEM:
        notify_queued()
        if job['cancel']:
            return touch(force=True, state='cancelled', stage='cancelled', status='Cancelled', detail='', speed='', speed_bps=0)
        src_name = p.get('platform') or 'YouTube'
        touch(force=True, state='running', stage='connect', percent=2.0, status=f'Connecting to {src_name}', detail='Turbo engine' if p['turbo'] else 'Fetching streams')
        try:
            os.makedirs(jobdir, exist_ok=True)
            err = first = None
            for n, (extras, basic, use_lock) in enumerate(plan):
                try:
                    if n:
                        shutil.rmtree(jobdir, ignore_errors=True)
                        os.makedirs(jobdir)
                        touch(force=True, stage='connect', percent=2.0, status='Trying fallback format', detail='Auto-recovery', speed='', speed_bps=0, eta='')
                    run(extras, basic, use_lock)
                    if basic: job['note'] = 'Saved in a lower quality because the best format was not available.'
                    elif n and (p['cover'] or p['sponsorblock']): job['note'] = 'Saved without extra post-processing (cover/SponsorBlock).'
                    err = None
                    break
                except Exception as ex:
                    print(f'ATTEMPT {n + 1}/{len(plan)} FAILED:', clean(ex))
                    if job['cancel'] or is_hard(ex): raise
                    first = first or ex
                    err = ex
            if err is not None: raise first
            files = [f for f in os.listdir(jobdir) if f.lower().endswith(MEDIA)]
            if not files: raise RuntimeError('Nothing was downloaded. The video may be bigger than the server limit; try a lower quality.')
            f = max(files, key=lambda n: os.path.getsize(os.path.join(jobdir, n)))
            path = os.path.join(jobdir, f)

            if is_gif and not job['cancel']:
                touch(force=True, stage='merge', percent=max(state['best'], 86.0),
                      status='Creating Animated GIF', detail='Optimizing palette (12 fps)', speed='', speed_bps=0, eta='')
                clip_dur = (p['clip'][1] - p['clip'][0]) if p['clip'] else 10
                path = convert_to_gif_ffmpeg(path, jobdir, max_sec=min(20, max(1, clip_dur)))
                f = os.path.basename(path)

            if not is_social and p['fmt'] == 'mp4' and p['sub'] and not job['cancel']:
                touch(force=True, stage='merge', percent=max(state['best'], 97.0),
                      status='Embedding subtitles', detail=f"Track: {p['sub']}", speed='', speed_bps=0, eta='')
                embedded = False
                try:
                    srt_bytes = cached(f"srt:{p['vid']}:{p['sub']}", lambda: download_srt_bytes(p['vid'], p['sub']), ttl=1800)
                    embedded = embed_srt_ffmpeg(path, srt_bytes, p['sub'], jobdir)
                except Exception as sub_ex:
                    print('SUBTITLE EMBED SKIPPED:', clean(sub_ex))
                if not embedded:
                    job['note'] = 'Video saved (subtitles were skipped because YouTube rate-limited captions).'

            size = round(os.path.getsize(path) / 1048576, 1)
            touch(force=True, state='ready', stage='ready', percent=100.0, status='Ready to save', detail=f'{size} MB',
                  speed='', speed_bps=0, eta='', file=path, name=safe_filename(f), size=size, mb_done=size, mb_total=size)
        except Exception as ex:
            was = job['cancel']
            shutil.rmtree(jobdir, ignore_errors=True)
            print('DOWNLOAD ERROR:', clean(ex))
            touch(force=True, state='cancelled' if was else 'error', stage='cancelled' if was else 'error',
                  status='Cancelled' if was else 'Failed', detail='', speed='', speed_bps=0, eta='',
                  error=None if was else friendly(ex))
    notify_queued()

@app.post('/api/download')
def download():
    d = request.get_json(silent=True) or {}
    raw_url = str(d.get('url') or '').strip()
    vid, _ = parse(raw_url)
    social = None if vid else parse_social(raw_url)
    if not vid and not social:
        return jsonify(status='error', message='Paste a valid YouTube, Instagram, Facebook or X link.'), 400

    ip = client_ip()
    with LOCK:
        live = [j for j in JOBS.values() if j['state'] in ('queued', 'running')]
        if len(live) >= MAX_QUEUE or sum(j['ip'] == ip for j in live) >= MAX_PER_IP:
            return jsonify(status='error', message='Server is busy. Please try again in a minute.'), 429
    if shutil.disk_usage(TMP).free / 1048576 < MIN_FREE_MB:
        return jsonify(status='error', message='Server storage is almost full. Please try again shortly.'), 503

    fmt = d.get('format') if d.get('format') in ('mp4', 'mp3', 'm4a', 'gif') else 'mp4'
    preset = d.get('preset') if d.get('preset') in ('ringtone', 'status', 'gif') else ''
    q = str(d.get('quality', '1080'))
    s, e = d.get('start'), d.get('end')
    clip_range = (s, e) if isinstance(s, (int, float)) and isinstance(e, (int, float)) and e > s >= 0 else None
    if fmt == 'gif':
        if clip_range and (clip_range[1] - clip_range[0]) > 20:
            clip_range = (clip_range[0], clip_range[0] + 20)
        elif not clip_range:
            clip_range = (0, 10)

    req_fid = str(d.get('fmt_id') or '').strip()
    if not FMT_ID_RE.match(req_fid):
        req_fid = ''
    user_aid = str(d.get('audio_id') or '').strip()
    if not AUDIO_ID_RE.match(user_aid):
        user_aid = ''

    est = None
    locked_fmt_id = req_fid or None
    locked_audio_id = None
    cache_key = ('v:' + vid) if vid else ('soc:' + social['id'])
    direct_url = None
    with LOCK:
        hit = CACHE.get(cache_key)
        if social:
            dhit = CACHE.get('soc_direct:' + social['id'])
            if dhit:
                direct_url = dhit[1]
    if hit and fmt != 'gif':
        sm = hit[1]
        if fmt == 'mp4':
            opt = next((o for o in sm['options'] if o['v'] == min(int(q) if q.isdigit() else 1080, MAX_HEIGHT)), None)
            if opt:
                est = opt['mb']
                locked_fmt_id = opt.get('fmt_id') or locked_fmt_id
        elif fmt == 'm4a':
            est = sm.get('audio_size')
            locked_audio_id = sm.get('audio_id')
        else:
            abr_i = int(d.get('abr')) if str(d.get('abr')) in ('128', '192', '320') else 192
            est = round(sm['seconds'] * abr_i * 1000 / 8 / 1048576 + (0.15 if bool(d.get('cover', True)) else 0), 1)
            locked_audio_id = sm.get('audio_id')

    p = dict(
        vid=vid,
        is_social=bool(social),
        social_key=social['key'] if social else '',
        direct_url=direct_url,
        platform=social['label'] if social else 'YouTube',
        target_url=social['url'] if social else f'https://www.youtube.com/watch?v={vid}',
        fmt=fmt,
        preset=preset,
        q=min(int(q) if q.isdigit() else 1080, MAX_HEIGHT),
        abr=str(d.get('abr')) if str(d.get('abr')) in ('128', '192', '320') else '192',
        sub=re.sub(r'[^\w-]', '', str(d.get('sub') or ''))[:12] if (fmt == 'mp4' and not social) else '',
        cover=fmt in ('mp3', 'm4a') and bool(d.get('cover', True)),
        turbo=bool(d.get('turbo', True)),
        sponsorblock=bool(d.get('sponsorblock', False)) and not social and fmt != 'gif',
        fmt_id=locked_fmt_id,
        audio_id=locked_audio_id,
        user_audio_id=user_aid or None,
        limit=int(float(d['limit']) * 1048576) if str(d.get('limit')) in ('1', '2', '5', '10') else 0,
        clip=clip_range,
    )

    jid = uuid.uuid4().hex[:16]
    now = time.time()
    job = dict(
        id=jid, state='queued', stage='queue', percent=0.0, status='Waiting in queue', detail='Starting soon',
        speed='', speed_bps=0.0, eta='', ip=ip, created=now, updated=now, last_push=0.0, seq=1,
        cond=threading.Condition(), cancel=False, file=None, name=None, size=None, error=None,
        conns=0, est=est, mb_done=0.0, mb_total=est, note=None,
    )
    with LOCK:
        JOBS[jid] = job
    threading.Thread(target=run_job, args=(job, p), daemon=True).start()
    return jsonify(status='success', job=jid)

@app.get('/api/status/<jid>')
def status(jid):
    with LOCK:
        j = JOBS.get(re.sub(r'\W', '', jid))
    if not j: return jsonify(state='gone'), 404
    return jsonify(job_snapshot(j))

@app.get('/api/events/<jid>')
def events(jid):
    jid = re.sub(r'\W', '', jid)
    with LOCK:
        j = JOBS.get(jid)
    if not j:
        return jsonify(state='gone'), 404

    def stream():
        last_seq = -1
        try:
            while True:
                with j['cond']:
                    if j['seq'] == last_seq:
                        j['cond'].wait(timeout=12.0)
                    with LOCK:
                        alive = jid in JOBS
                    if not alive:
                        yield 'event: gone\ndata: {"state":"gone"}\n\n'
                        break
                    changed = (j['seq'] != last_seq)
                    last_seq = j['seq']
                    snap = job_snapshot(j) if changed else None
                if snap is None:
                    yield ': keepalive\n\n'
                    continue
                yield f'data: {json.dumps(snap, separators=(",", ":"))}\n\n'
                if snap['state'] in ('delivered', 'error', 'cancelled'):
                    break
        except GeneratorExit:
            return

    resp = Response(stream_with_context(stream()), mimetype='text/event-stream')
    resp.headers['Cache-Control'] = 'no-cache, no-transform'
    resp.headers['Connection'] = 'keep-alive'
    resp.headers['X-Accel-Buffering'] = 'no'
    return resp

@app.post('/api/cancel')
def cancel():
    jid = re.sub(r'\W', '', str((request.get_json(silent=True) or {}).get('job') or ''))
    with LOCK:
        j = JOBS.get(jid)
    if j:
        j['cancel'] = True
        if j['state'] in ('queued', 'running'):
            notify_job(j, force=True, status='Cancelling...', detail='', speed='', speed_bps=0)
        if j['state'] in ('ready', 'delivered'):
            wipe(jid, True)
    return jsonify(status='ok')

# ---- RESUMABLE FILE STREAMING (Supports HTTP 206 Partial Content / Range) --------------
@app.get('/api/file/<jid>')
def get_file(jid):
    jid = re.sub(r'\W', '', jid)
    with LOCK:
        j = JOBS.get(jid)
        if not j or j['state'] not in ('ready', 'sending', 'delivered') or not j.get('file') or not os.path.isfile(j['file']):
            abort(404)
        file_path = j['file']
        file_size = os.path.getsize(file_path)
        j['conns'] += 1

    start, end = 0, file_size - 1
    status_code = 200
    rng = request.headers.get('Range')
    if rng:
        m = RANGE_RE.match(rng.strip())
        if m:
            s_str, e_str = m.groups()
            if s_str:
                start = int(s_str)
                end = int(e_str) if e_str else file_size - 1
            elif e_str:
                suffix = int(e_str)
                start = max(0, file_size - suffix)
                end = file_size - 1
            if start >= file_size or end < start:
                with LOCK:
                    j['conns'] -= 1
                resp = Response(status=416)
                resp.headers['Content-Range'] = f'bytes */{file_size}'
                return resp
            end = min(end, file_size - 1)
            status_code = 206

    length = end - start + 1
    is_final_slice = (end >= file_size - 1)
    notify_job(j, force=True, state='sending', stage='save', status='Saving to your device', detail=f"{j['size']} MB", speed='', speed_bps=0)

    def done():
        with LOCK:
            j['conns'] -= 1
            idle = j['conns'] <= 0
        if idle and is_final_slice:
            notify_job(j, force=True, state='delivered', stage='done', status='Saved to device', detail='Complete', speed='', speed_bps=0)
            t = threading.Timer(30, wipe, args=(jid, True))
            t.daemon = True
            t.start()

    def body():
        try:
            with open(file_path, 'rb') as f:
                if start:
                    f.seek(start)
                left = length
                while left > 0:
                    chunk = f.read(min(524288, left))
                    if not chunk:
                        break
                    left -= len(chunk)
                    yield chunk
        finally:
            done()

    name = j['name']
    ascii_name = name.encode('ascii', 'ignore').decode().replace('"', '') or 'video.mp4'
    resp = Response(body(), status=status_code, mimetype=mimetypes.guess_type(name)[0] or 'application/octet-stream')
    resp.headers['Accept-Ranges'] = 'bytes'
    resp.headers['Content-Length'] = str(length)
    if status_code == 206:
        resp.headers['Content-Range'] = f'bytes {start}-{end}/{file_size}'
    resp.headers['Content-Disposition'] = f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quote(name)}'
    resp.headers['Cache-Control'] = 'no-store'
    resp.headers['X-Accel-Buffering'] = 'no'
    return resp

@app.get('/api/health')
def health():
    with LOCK:
        job_count = len(JOBS)
        cache_count = len(CACHE)
    return jsonify(
        ok=True, sse=True, turbo=True, search=True, fast_search=True, fast_info=True, suggest=True,
        range_support=True, social=True, chapters=True, multi_audio=True, gif=True,
        yt_dlp=yt_dlp.version.__version__, render=IS_RENDER,
        ffmpeg=bool(shutil.which('ffmpeg') or FFMPEG), node=bool(shutil.which('node')), deno=bool(shutil.which('deno')),
        ejs=importlib.util.find_spec('yt_dlp_ejs') is not None, clients=YT_CLIENTS or 'default',
        cookies=bool(COOKIE_SRC), ig_cookies=bool(IG_COOKIE_SRC),
        max_height=MAX_HEIGHT, max_playlist=MAX_PLAYLIST, max_mb=MAX_MB, max_jobs=MAX_JOBS,
        jobs=job_count, cache_items=cache_count, free_mb=int(shutil.disk_usage(TMP).free / 1048576),
    )

def janitor():
    while True:
        time.sleep(30)
        now = time.time()
        with LOCK:
            items = list(JOBS.items())
            stale_cache = [k for k, v in CACHE.items() if now - v[0] > 1800]
            for k in stale_cache:
                CACHE.pop(k, None)
        for jid, j in items:
            age = now - j['updated']
            st = j['state']
            if (st == 'ready' and age > READY_TTL) or (st == 'sending' and age > 3600) or (st in ('delivered', 'error', 'cancelled') and age > 120):
                wipe(jid, True)
            elif st == 'running' and age > 3600:
                j['cancel'] = True
        for n in os.listdir(TMP):
            p = os.path.join(TMP, n)
            try:
                with LOCK:
                    active = n in JOBS
                if not active and now - os.path.getmtime(p) > 300:
                    shutil.rmtree(p, ignore_errors=True)
            except OSError:
                pass

threading.Thread(target=janitor, daemon=True).start()

@app.route('/')
def index():
    try: return send_from_directory(app.static_folder, 'index.html')
    except Exception: return jsonify(ok=True, message='Vidgo API is running. Build the frontend into ./dist to serve the UI here.')

@app.route('/<path:path>')
def static_proxy(path):
    if path.startswith('api/'):
        abort(404)
    resp = send_from_directory(app.static_folder, path)
    if path == 'sw.js':
        resp.headers['Cache-Control'] = 'no-cache'
    return resp

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    print(f'\n🚀 Vidgo Backend v3.5 running on http://localhost:{port}')
    print(f'   Mode: {"Render" if IS_RENDER else "Localhost"} | Max Quality: {MAX_HEIGHT}p | FFmpeg: {bool(shutil.which("ffmpeg") or FFMPEG)} | Social + Multi-Audio + Chapters + GIF: ON\n')
    app.run(host='0.0.0.0', port=port, threaded=True)