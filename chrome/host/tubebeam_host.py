#!/usr/bin/env python3
"""TubeBeam native messaging helper.

Chrome extensions cannot open TCP sockets, so the extension sends small JSON requests to this
script (Chrome's native messaging: 4-byte little-endian length + UTF-8 JSON on stdin/stdout) and
the script drives the `adb` binary, exactly like the Android app drives its embedded ADB client:

    adb connect <host>:5555
    adb -s <host>:5555 shell "input keyevent KEYCODE_WAKEUP; am start -a android.intent.action.VIEW -d '<url>' -p <pkg>"

Requests: {"cmd": "ping" | "probe" | "test" | "send" | "wake" | "find", ...}. Every response has
"ok"; failures carry "error" (unreachable | refused | unauthorized | timeout | offline | no_player |
no_adb | bad_url | not_found | unknown) and "message". Long operations stream {"progress": ...}
messages before the final answer. Standard library only; Python 3.8+.

    python3 tubebeam_host.py --selftest      # checks adb and prints what "ping" would answer
"""
import base64
import concurrent.futures
import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import time

VERSION = '0.1.0'

# Which app on the TV should receive the VIEW intent, most preferred first (same list as the app).
PREFERRED = [
    'com.liskovsoft.smarttubetv.beta',
    'org.smarttube.stable',
    'com.teamsmart.videomanager.tv',
    'com.liskovsoft.smarttubetv',
    'com.google.android.youtube.tv',
]
FALLBACK_RE = re.compile(r'smarttube|liskovsoft|teamsmart|videomanager', re.I)

WAKE = 'input keyevent KEYCODE_WAKEUP'
ENQUEUE_EXTRA = 'add_to_queue'
DETECT_COMMAND = 'pm list packages'
IDENTITY_COMMAND = 'getprop ro.serialno; settings get secure android_id'
# Only canonical video URLs (what youtube.js produces) ever reach `am start`.
URL_RE = re.compile(r'^https://www\.youtube\.com/watch\?v=[A-Za-z0-9_-]{11}(?:&t=\d{1,6})?(?:&list=[A-Za-z0-9_-]{2,})?$')

SEND_CONNECT_BUDGET_S = 6.0      # the app uses 4 s; adb's own handshake needs a little slack
SHELL_TIMEOUT_S = 8.0
FIND_PROBE_TIMEOUT_S = 0.4
FIND_CONNECT_BUDGET_S = 3.0


class HostError(Exception):
    def __init__(self, code, message, **extra):
        super().__init__(message)
        self.code = code
        self.extra = extra


def log(*args):
    # Chrome only keeps stderr with --enable-logging; never write anything but frames to stdout.
    print('[tubebeam]', *args, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- framing

def read_message(stream=None):
    stream = stream or sys.stdin.buffer
    raw = stream.read(4)
    if len(raw) < 4:
        return None
    (length,) = struct.unpack('<I', raw)
    data = stream.read(length)
    if len(data) < length:
        return None
    return json.loads(data.decode('utf-8'))


def write_message(obj, stream=None):
    stream = stream or sys.stdout.buffer
    data = json.dumps(obj, separators=(',', ':')).encode('utf-8')
    stream.write(struct.pack('<I', len(data)) + data)
    stream.flush()


# ---------------------------------------------------------------- adb

def find_adb():
    env = os.environ.get('TUBEBEAM_ADB')
    if env and os.access(env, os.X_OK):
        return env
    home = os.path.expanduser('~')
    # The browser starts us with a minimal PATH, so look in the usual SDK spots too.
    extra = [
        '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/opt/android-sdk/platform-tools',
        os.path.join(home, 'Android', 'Sdk', 'platform-tools'),
        os.path.join(home, 'Library', 'Android', 'sdk', 'platform-tools'),
        os.path.join(home, '.local', 'bin'),
    ]
    for var in ('ANDROID_HOME', 'ANDROID_SDK_ROOT'):
        if os.environ.get(var):
            extra.append(os.path.join(os.environ[var], 'platform-tools'))
    path = os.pathsep.join([os.environ.get('PATH', '')] + extra)
    return shutil.which('adb', path=path)


ADB = find_adb()


def adb(*args, timeout=10.0):
    """Runs adb and returns (stdout+stderr, returncode). Raises HostError('timeout') if it hangs."""
    if not ADB:
        raise HostError('no_adb', 'adb was not found on this computer')
    try:
        p = subprocess.run([ADB, *args], capture_output=True, text=True, timeout=timeout,
                           stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise HostError('timeout', 'adb %s timed out after %.0f s' % (args[0], timeout))
    return (p.stdout or '') + (p.stderr or ''), p.returncode


def probe(host, port, timeout):
    """TCP reachability: 'open' (something listens), 'closed' (refused), 'unreachable'."""
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return 'open'
    except ConnectionRefusedError:
        return 'closed'
    except (socket.timeout, OSError):
        return 'unreachable'


def classify_state(text):
    t = text.lower()
    if 'unauthorized' in t:
        return 'unauthorized'
    if 'offline' in t:
        return 'offline'
    if 'not found' in t or 'no devices' in t:
        return 'missing'
    if t.strip() == 'device' or t.strip().endswith('device'):
        return 'device'
    return 'unknown'


def connect(host, port, budget_s, progress=None, wait_for_auth=True):
    """Makes sure adb has an authorized connection to host:port and returns its serial.

    Fails fast with typed errors when nothing listens, then polls `adb get-state` until the TV
    reports `device`. While the TV is `unauthorized` it is showing its trust prompt; the caller
    decides how long to wait (a send gives up quickly, the options page waits for the user).
    """
    serial = '%s:%d' % (host, int(port))
    reach = probe(host, port, min(budget_s, 4.0))
    if reach == 'closed':
        raise HostError('refused', '%s refused the connection on port %s' % (host, port))
    if reach == 'unreachable':
        raise HostError('unreachable', "can't reach %s" % host)

    deadline = time.monotonic() + budget_s
    adb('connect', serial, timeout=max(5.0, min(budget_s, 15.0)))
    reported = False
    reconnected = False
    seen = 'unknown'
    while True:
        out, _ = adb('-s', serial, 'get-state', timeout=5.0)
        seen = classify_state(out)
        if seen == 'device':
            return serial
        if seen == 'unauthorized':
            if not wait_for_auth:
                raise HostError('unauthorized', '%s has not trusted this computer' % host)
            if progress and not reported:
                progress({'progress': 'waiting_for_approval', 'host': host})
                reported = True
        elif seen in ('offline', 'missing') and not reconnected:
            # A stale entry from before the TV rebooted; reconnecting usually fixes it.
            adb('disconnect', serial, timeout=5.0)
            adb('connect', serial, timeout=max(5.0, min(budget_s, 15.0)))
            reconnected = True
        if time.monotonic() >= deadline:
            break
        time.sleep(0.5)
    if seen == 'unauthorized':
        raise HostError('unauthorized', '%s has not trusted this computer' % host)
    if seen == 'offline':
        raise HostError('offline', '%s is connected but offline' % host)
    raise HostError('timeout', 'timed out waiting for %s' % host)


def shell(serial, command, timeout=SHELL_TIMEOUT_S):
    out, rc = adb('-s', serial, 'shell', command, timeout=timeout)
    if rc != 0:
        state = classify_state(out)
        if state == 'unauthorized':
            raise HostError('unauthorized', 'the TV has not trusted this computer')
        if state in ('offline', 'missing'):
            raise HostError('offline', 'the TV went offline')
    return out


# ---------------------------------------------------------------- pure helpers (unit-tested)

def shell_quote(s):
    """Single-quotes for the TV's shell; the URL contains `&`."""
    return "'" + s.replace("'", "'\\''") + "'"


def build_command(url, pkg, wake, enqueue=False):
    parts = []
    if wake:
        parts.append(WAKE + '; ')
    parts.append('am start -a android.intent.action.VIEW -d ' + shell_quote(url))
    if enqueue:
        parts.append(' --ez %s true' % ENQUEUE_EXTRA)
    if pkg:
        parts.append(' -p ' + pkg)
    return ''.join(parts)


def looks_like_failure(output):
    """`am start` exits 0 even when it fails; the failure is only in its output."""
    o = output.lower()
    return 'error' in o or 'unable to resolve' in o or 'exception' in o or 'does not exist' in o


def candidates_from(pm_list_output):
    installed = [l.strip()[len('package:'):] if l.strip().startswith('package:') else l.strip()
                 for l in pm_list_output.splitlines()]
    installed = [p for p in installed if p]
    exact = [p for p in PREFERRED if p in installed]
    fuzzy = sorted(p for p in installed if p not in exact and FALLBACK_RE.search(p))
    return exact + fuzzy


def pick_from(pm_list_output):
    c = candidates_from(pm_list_output)
    return c[0] if c else None


def _usable(v):
    l = v.lower()
    return (len(l) >= 3 and l not in ('unknown', 'null', '0000000000000000')
            and not l.startswith('error') and any(ch != '0' for ch in l))


def parse_identity(output):
    """First line serial, second line android_id; 'serial:…' preferred, 'android_id:…' fallback."""
    lines = [l.strip() for l in output.splitlines() if l.strip()]
    serial = lines[0] if len(lines) > 0 and _usable(lines[0]) else None
    android_id = lines[1] if len(lines) > 1 and _usable(lines[1]) else None
    if serial:
        return 'serial:' + serial
    if android_id:
        return 'android_id:' + android_id
    return None


def hosts_around(ip, prefix):
    """All usable hosts of the enclosing network, shrunk to the /24 containing ip when larger."""
    p = min(max(int(prefix), 24), 30)
    net = ipaddress.IPv4Network('%s/%d' % (ip, p), strict=False)
    return [str(h) for h in net.hosts() if str(h) != str(ip)]


def valid_url(url):
    return bool(URL_RE.match(url or ''))


def key_fingerprint(pub_path=None):
    """MD5 of the adb public key, colon-separated, as the TV shows it in its trust prompt."""
    if pub_path is None:
        base = os.environ.get('ANDROID_SDK_HOME') or os.environ.get('ANDROID_USER_HOME') or os.path.join(os.path.expanduser('~'), '.android')
        pub_path = os.path.join(base, 'adbkey.pub')
    try:
        with open(pub_path) as f:
            blob = f.read().split()[0]
        digest = hashlib.md5(base64.b64decode(blob)).digest()
        return ':'.join('%02X' % b for b in digest)
    except (OSError, IndexError, ValueError):
        return None


# ---------------------------------------------------------------- network discovery

def local_subnets():
    """[(ip, prefix, ifname)] for this machine's IPv4 interfaces, virtual bridges left out."""
    out = []
    try:
        p = subprocess.run(['ip', '-j', '-4', 'addr', 'show'], capture_output=True, text=True, timeout=3)
        for iface in json.loads(p.stdout or '[]'):
            name = iface.get('ifname', '')
            if name == 'lo' or re.match(r'^(docker|br-|veth|virbr|tun|tap|wg|zt|tailscale)', name):
                continue
            for a in iface.get('addr_info', []):
                if a.get('family') == 'inet' and a.get('scope') == 'global':
                    out.append((a['local'], int(a['prefixlen']), name))
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    if not out:
        # Portable fallback: the address a UDP socket would use towards the internet, assumed /24.
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(('192.0.2.1', 9))
                out.append((s.getsockname()[0], 24, 'default'))
        except OSError:
            pass
    return out


def sweep(port, exclude, progress=None):
    """TCP-connects to port on every host of the relevant local subnets; returns the open ones."""
    subnets = local_subnets()
    if exclude:
        # The TV's old address tells us which subnet it lived in; sweep that one first.
        try:
            ex = ipaddress.IPv4Address(exclude)
            subnets.sort(key=lambda s: 0 if ex in ipaddress.IPv4Network('%s/%d' % (s[0], s[1]), strict=False) else 1)
        except ValueError:
            pass
    hosts = []
    for ip, prefix, _ in subnets[:2]:
        hosts += [h for h in hosts_around(ip, prefix) if h != exclude]
    if progress:
        progress({'progress': 'sweeping', 'count': len(hosts)})
    found = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=48) as pool:
        for host, state in zip(hosts, pool.map(lambda h: probe(h, port, FIND_PROBE_TIMEOUT_S), hosts)):
            if state == 'open':
                found.append(host)
    return found


def identity_of(host, port):
    try:
        serial = connect(host, port, FIND_CONNECT_BUDGET_S, wait_for_auth=False)
        return parse_identity(shell(serial, IDENTITY_COMMAND, timeout=4.0))
    except HostError:
        return None


# ---------------------------------------------------------------- commands

def cmd_ping(req, progress):
    version = None
    if ADB:
        try:
            out, _ = adb('version', timeout=5.0)
            version = out.strip().splitlines()[0] if out.strip() else None
        except HostError as e:
            version = 'error: %s' % e
    return {'version': VERSION, 'python': sys.version.split()[0], 'adb': ADB, 'adbVersion': version,
            'fingerprint': key_fingerprint(), 'hostPath': os.path.abspath(__file__)}


def cmd_probe(req, progress):
    targets = req.get('targets') or []
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
        states = list(pool.map(lambda t: probe(t['host'], int(t.get('port', 5555)), 1.5), targets))
    return {'results': {'%s:%d' % (t['host'], int(t.get('port', 5555))): s for t, s in zip(targets, states)}}


def cmd_test(req, progress):
    """Connects (waiting for the trust prompt if needed) and reports what the TV is."""
    budget = float(req.get('timeoutMs', 60000)) / 1000.0
    serial = connect(req['host'], req.get('port', 5555), budget, progress)
    progress({'progress': 'reading'})
    info = shell(serial, 'getprop ro.product.model; getprop ro.build.version.release', timeout=6.0).splitlines()
    identity = parse_identity(shell(serial, IDENTITY_COMMAND, timeout=6.0))
    candidates = candidates_from(shell(serial, DETECT_COMMAND, timeout=10.0))
    return {'model': (info[0].strip() if info else '') or None,
            'androidVersion': (info[1].strip() if len(info) > 1 else '') or None,
            'identity': identity, 'candidates': candidates, 'package': candidates[0] if candidates else None}


def cmd_send(req, progress):
    url = req.get('url') or ''
    if not valid_url(url):
        raise HostError('bad_url', 'not a canonical YouTube video URL')
    serial = connect(req['host'], req.get('port', 5555), SEND_CONNECT_BUDGET_S, progress)
    pkg = req.get('package') or pick_from(shell(serial, DETECT_COMMAND, timeout=10.0))
    if not pkg:
        # Without a player the TV's stub handler just toasts "You don't have an app that can do this".
        raise HostError('no_player', 'no SmartTube or YouTube app on the TV')
    wake = bool(req.get('wake', True))
    enqueue = bool(req.get('enqueue', False))
    first = shell(serial, build_command(url, pkg, wake, enqueue))
    used = pkg
    if looks_like_failure(first):
        # The stored package may be gone or no longer handle youtube.com; let the TV choose.
        second = shell(serial, build_command(url, None, False, enqueue))
        if looks_like_failure(second):
            raise HostError('unknown', second.strip() or 'am start failed')
        used = None
    identity = parse_identity(shell(serial, IDENTITY_COMMAND, timeout=6.0)) if req.get('readIdentity') else None
    return {'packageUsed': used, 'identity': identity}


def cmd_wake(req, progress):
    serial = connect(req['host'], req.get('port', 5555), SEND_CONNECT_BUDGET_S, progress)
    shell(serial, WAKE)
    return {}


def cmd_find(req, progress):
    """Locates a TV whose IP changed: sweep the LAN for port 5555, compare identities."""
    wanted = req.get('identity')
    if not wanted:
        raise HostError('not_found', 'no identity recorded for this TV')
    port = int(req.get('port', 5555))
    candidates = sweep(port, req.get('exclude'), progress)
    progress({'progress': 'verifying', 'count': len(candidates)})
    # A few at a time: connecting to a stranger's TV with debugging on would show its trust prompt.
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for host, identity in zip(candidates, pool.map(lambda h: identity_of(h, port), candidates)):
            if identity == wanted:
                return {'host': host}
    raise HostError('not_found', 'no TV with identity %s answered on port %d' % (wanted, port))


COMMANDS = {'ping': cmd_ping, 'probe': cmd_probe, 'test': cmd_test, 'send': cmd_send, 'wake': cmd_wake, 'find': cmd_find}


def handle(req, progress):
    started = time.monotonic()
    cmd = (req or {}).get('cmd')
    reply = {'id': (req or {}).get('id')}
    try:
        fn = COMMANDS.get(cmd)
        if not fn:
            raise HostError('unknown', 'unknown command %r' % cmd)
        reply.update(fn(req, progress))
        reply['ok'] = True
    except HostError as e:
        reply.update({'ok': False, 'error': e.code, 'message': str(e), **e.extra})
    except Exception as e:  # noqa: BLE001 - anything else is still a JSON answer, never a crash
        log('unexpected', repr(e))
        reply.update({'ok': False, 'error': 'unknown', 'message': '%s: %s' % (type(e).__name__, e)})
    reply['durationMs'] = int((time.monotonic() - started) * 1000)
    return reply


def serve():
    while True:
        req = read_message()
        if req is None:
            return
        rid = (req or {}).get('id')

        def progress(msg, rid=rid):
            write_message({'id': rid, **msg})

        write_message(handle(req, progress))


def main(argv):
    if '--selftest' in argv:
        print(json.dumps(handle({'cmd': 'ping'}, lambda m: None), indent=2))
        return 0
    serve()
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
