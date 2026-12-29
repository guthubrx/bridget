"""Vérifications locales de l'écoute, de la connexion acceptée et de l'agent.
Aucune ligne de commande et aucun chemin de processus ne sort de ce lecteur.
"""
import json
import os
from pathlib import Path
import re
import socket
import struct
import subprocess
import sys

MAC = sys.platform == 'darwin'
UID = os.getuid()
HOME = Path.home()
LSOF = '/usr/sbin/lsof' if MAC else '/usr/bin/lsof'
RESERVED = {2375, 2376, 3306, 3737, 3773, 4747, 5037, 5432, 5672, 5900,
            5984, 6379, 6443, 8888, 9000, 9092, 9200, 9300, 11211, 27017}


def identity(pid):
    if MAC:
        import ctypes
        data = ctypes.create_string_buffer(136)
        if ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo(pid, 3, 0, data, 136) != 136:
            raise OSError()
        _, status, _, num, parent, uid = struct.unpack_from('=6I', data)
        if uid != UID or num != pid or status in (1, 5):
            raise OSError()
        sec, micro = struct.unpack_from('=QQ', data, 120)
        return parent, sec * 1000000 + micro
    folder = Path('/proc') / str(pid)
    if folder.stat().st_uid != UID:
        raise OSError()
    stat = (folder / 'stat').read_bytes().rsplit(b')', 1)[1].split()
    if stat[0] in (b'Z', b'X'):
        raise OSError()
    return int(stat[1]), int(stat[19])


def agent(pid):
    for _ in range(64):
        if pid <= 1:
            return None
        try:
            parent, birth = identity(pid)
            file = HOME / '.cache/bridget-core/agent-pids' / str(pid)
            if file.is_file() and not file.is_symlink():
                st = file.stat()
                if st.st_uid == UID and st.st_size < 16384 and not st.st_mode & 0o022:
                    marker = json.loads(file.read_bytes())
                    if marker.get('pid') == pid and marker.get('birth') == birth:
                        return marker.get('instance_id')
            pid = parent
        except (OSError, ValueError, IndexError):
            return None
    return None


def program_of(pid):
    if MAC:
        import ctypes
        data = ctypes.create_string_buffer(4096)
        if ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidpath(pid, data, len(data)) <= 0:
            raise OSError()
        return Path(os.fsdecode(data.value))
    return Path('/proc') / str(pid) / 'exe'


def caller():
    # Le descripteur est celui du client accepté. Ne jamais croire un pid fourni par la requête.
    with socket.socket(fileno=3) as client:
        if MAC:
            pid = client.getsockopt(0, 2)
        else:
            pid, uid, _ = struct.unpack('=iII', client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != UID:
                return None
        # Le client autorisé est la passerelle installée. Celle-ci vient
        # de contrôler l'identité et les droits de cet agent auprès du service.
        birth = identity(pid)[1]
        return os.path.samefile(program_of(pid), HOME / '.local/bin/bridget') and identity(pid)[1] == birth


def sockets(*flags):
    out = subprocess.run([LSOF, '-nP', '-w', '-a', '-u', str(UID), '-F0pcfn', *flags],
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4)
    if out.returncode not in (0, 1):
        raise OSError()
    pid, name, fd = 0, '', ''
    for field in out.stdout.split(b'\0'):
        tag = field.lstrip(b'\n').decode(errors='replace')
        if tag.startswith('p'):
            pid = int(tag[1:])
        if tag.startswith('c'):
            name = tag[1:]
        if tag.startswith('f'):
            fd = tag[1:]
        if tag.startswith('n') and pid:
            yield pid, name, fd, tag[1:]


def web_program(name):
    return re.match(r'^(node|next-server|deno|bun|python|php|ruby|vite|uvicorn|gunicorn|http-server|serve|dotnet)', name, re.I) is not None


def web(pid):
    command = subprocess.check_output(['/bin/ps' if MAC else '/usr/bin/ps', '-ww', '-p', str(pid),
                                       '-o', 'command='], stderr=subprocess.DEVNULL, timeout=2).decode(errors='replace')
    if re.search(r'--(?:inspect|debug|remote-debugging)|\b(?:devtools|jupyter|electron|debugpy|redis|mcp-server)\b', command, re.I):
        return False
    return bool(re.search(
        r'(?:^|[\s/])(?:http\.server|uvicorn|gunicorn|flask|django|vite(?:\.js)?|next(?:-server)?|nuxt|webpack-dev-server|parcel|'
        r'astro|http-server|serve(?:\.js)?|live-server|storybook|docusaurus|svelte-kit|esbuild|'
        r'(?:app|main|server|index|dev|web|manage)\.(?:[cm]?js|ts|py|rb)|bin/rails)(?:\s|$)|\bphp\s+-S\b|\bdotnet run\b',
        command, re.I))


def discover(roots):
    candidates = []
    for pid, name, fd, endpoint in sockets('-iTCP', '-sTCP:LISTEN'):
        m = re.fullmatch(r'(\*|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):([0-9]+)', endpoint)
        if not m or not fd.isdigit() or not web_program(name):
            continue
        port = int(m[2])
        if port < 1024 or port in RESERVED or 9222 <= port <= 9239:
            continue
        try:
            born = identity(pid)[1]
            candidates.append((pid, fd, port, str(born), '::1' if m[1].startswith('[') else '127.0.0.1'))
        except (OSError, subprocess.SubprocessError):
            continue
    if not candidates:
        return []
    pids = ','.join(str(p) for p in set(c[0] for c in candidates))
    dirs = {p: Path(d).resolve() for p, _, fd, d in sockets('-p', pids, '-d', 'cwd') if fd == 'cwd'}
    projects = [(idx, Path(d).resolve()) for idx, d in enumerate(roots) if os.path.isabs(d)]
    projects.sort(key=lambda t: -len(t[1].parts))
    results = []
    for pid, fd, port, birth, host in candidates:
        cwd = dirs.get(pid)
        if not cwd or cwd == HOME or len(cwd.parts) < 3 or cwd.is_relative_to(HOME / '.cache/bridget-core'):
            continue
        project = next((i for i, d in projects if len(d.parts) >= 3 and d != HOME and cwd.is_relative_to(d)), -1)
        if project < 0 and not agent(pid):
            continue
        # Ne lire la commande qu'après avoir établi la portée du projet.
        # Si le processus a été remplacé pendant l'examen, ne rien publier.
        try:
            if not web(pid):
                continue
            folder = cwd.stat()
            if str(identity(pid)[1]) != birth:
                continue
        except (OSError, subprocess.SubprocessError):
            continue
        results.append(dict(pid=pid, birth=birth, fd=fd, host=host, port=port, project=project,
                            directory=f'{folder.st_dev}.{folder.st_ino}'))
    return results[:64]


def check(row, local):
    pid, birth, expected = row['pid'], row['birth'], row['port']
    if str(identity(pid)[1]) != birth:
        return False
    # Un serveur peut changer de projet sans changer de processus ni de port.
    if MAC:
        dirs = [Path(name) for p, _, fd, name in sockets('-p', str(pid), '-d', 'cwd')
                if p == pid and fd == 'cwd']
        if len(dirs) != 1:
            return False
        folder = dirs[0].stat()
    else:
        folder = (Path('/proc') / str(pid) / 'cwd').stat()
    if row['directory'] != f'{folder.st_dev}.{folder.st_ino}':
        return False
    listening, connected = False, not local
    # Après le raccordement mais avant le premier octet. Détecter un autre
    # propriétaire, même si le premier processus est toujours vivant.
    for p, _, fd, dest in sockets('-p', str(pid), '-iTCP'):
        if p != pid:
            continue
        if fd == row['fd'] and '->' not in dest and dest.endswith(':'+str(expected)):
            listening = True
        if local and dest.endswith(':'+str(local)) and re.fullmatch(
                r'(?:127\.0\.0\.1|\[::(?:ffff:127\.0\.0\.1|1)\]):'+str(expected)+
                r'->(?:127\.0\.0\.1|\[::(?:ffff:127\.0\.0\.1|1)\]):'+str(local), dest):
            connected = True
    return listening and connected and str(identity(pid)[1]) == birth


def read(query):
    if query.get('caller'):
        return caller()
    if query.get('conversation'):
        # Le service propriétaire du fil doit aussi détenir la base consultée
        # et l'autre extrémité de cette connexion locale déjà établie.
        pid, port, local = query['pid'], query['port'], query['local']
        birth = identity(pid)[1]
        base = str(HOME / '.t3/userdata/statev2.sqlite')
        peer = f'127.0.0.1:{port}->127.0.0.1:{local}'
        if not any(p == pid and n == peer for p, _, _, n in sockets('-p', str(pid), '-iTCP')):
            return False
        return (any(p == pid and n == base for p, _, _, n in sockets('-p', str(pid), base))
                and identity(pid)[1] == birth)
    if 'row' in query:
        return check(query['row'], query.get('local'))
    return discover(query['roots'])


try:
    result = read(json.load(sys.stdin))
except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, IndexError):
    result = None
print(json.dumps(result))
