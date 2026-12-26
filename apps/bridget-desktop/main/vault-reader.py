"""Lecteur isolé. Le protocole ne relaie aucune sortie brute de KeePassXC."""
import collections
import fcntl
import hashlib
import json
import os
import re
import resource
import runpy
import select
import stat
import subprocess
import sys
import tempfile
import time
import unicodedata
import uuid
from contextlib import ExitStack
from pathlib import Path

resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
os.umask(0o077)
fs = runpy.run_path(str(Path(__file__).with_name('code-file.py')))
CLI = '/opt/homebrew/bin/keepassxc-cli'
LIMIT = 128 * 1024 * 1024
MAGIC = bytes.fromhex('03d9a29a67fb4bb5')


class Closed(Exception):
    pass


def check(ok, code='closed'):
    if not ok:
        raise Closed(code)


def single(s, maximum=4096):
    return isinstance(s, str) and 0 < len(s.encode()) <= maximum and all(
        unicodedata.category(c) not in ('Cc', 'Cf', 'Zp', 'Zl') for c in s)


def entry(name):
    return (single(name, 400) and not name.startswith('-') and not re.search(r"""["'\\]""", name)
            and all(part not in ('', '.', '..') and part == part.strip() for part in name.split('/')))


def snapshot(fd):
    info = os.fstat(fd)
    check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
          and 0 < info.st_size <= LIMIT, 'file')
    data = os.pread(fd, info.st_size + 1, 0)
    check(len(data) == info.st_size and data.startswith(MAGIC), 'file')
    version = (info.st_ino, info.st_dev, info.st_mode, info.st_mtime_ns, hashlib.sha256(data).digest())
    return version, data


def write_private(path, data):
    with open(path, 'xb') as out:
        out.write(data)
        out.flush()
        fs['sync_file'](out.fileno())


class Original:
    def __init__(self, path, work, home):
        self.home = home
        self.work = work
        self.path = Path(path)
        check(self.path.is_absolute() and self.path.suffix.lower() == '.kdbx'
              and os.path.realpath(self.path) == str(self.path), 'file')
        self.parent, self.name = str(self.path.parent), self.path.name
        with open(self.path, 'rb', opener=lambda p, _: os.open(p, fs['FLAGS'])) as source:
            self.version, data = snapshot(source.fileno())
        write_private(self.work, data)

    def verify(self):
        check(os.path.realpath(self.path) == str(self.path), 'changed')
        with open(self.path, 'rb', opener=lambda p, _: os.open(p, fs['FLAGS'])) as source:
            check(snapshot(source.fileno())[0] == self.version, 'changed')

    def publish(self):
        # Le lecteur n'ouvre jamais l'original en écriture. Comparaison aussi
        # après l'échange atomique, pour couvrir le dernier changement de nom.
        name = self.name
        with ExitStack() as stack:
            parent = fs['subdirectory'](stack, self.parent, [])
            fd = os.open(name, fs['FLAGS'], dir_fd=parent)
            stack.callback(os.close, fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            version, original = snapshot(fd)
            check(version == self.version, 'changed')
            info = os.fstat(fd)
            check(info.st_mode & stat.S_IWUSR and not info.st_mode & 0o7000, 'file')
            with self.work.open('rb') as current:
                _, updated = snapshot(current.fileno())
            check(original != updated, 'changed')
            backup = self.home / ('avant-' + hashlib.sha256(os.fsencode(self.path)).hexdigest() + '.kdbx')
            temp = self.work.parent / ('ancien-' + uuid.uuid4().hex)
            write_private(temp, original)
            if backup.exists():
                with open(backup, 'rb', opener=lambda p, _: os.open(p, fs['FLAGS'])) as before:
                    snapshot(before.fileno())
            os.replace(temp, backup)
            temporary = '.bridget-' + uuid.uuid4().hex + '.kdbx'
            out = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=parent)
            stack.callback(os.close, out)
            disposable = out
            try:
                check(os.write(out, updated) == len(updated))
                fs['metadata'](fd, out, info)
                os.utime(out, None)
                fs['sync_file'](out)
                self.verify()
                check(fs['same'](parent, temporary, out) and fs['same'](parent, name, fd), 'changed')
                fs['exchange'](parent, temporary, name)
                disposable = None
                try:
                    check(fs['same'](parent, temporary, fd) and fs['same'](parent, name, out), 'changed')
                    check(snapshot(fd)[0] == version, 'changed')
                    current_version, contents = snapshot(out)
                    check(contents == updated, 'changed')
                    self.version = current_version
                    self.verify()
                except Exception:
                    if fs['same'](parent, name, out) and snapshot(out)[1] == updated and fs['same'](parent, temporary, fd):
                        fs['exchange'](parent, temporary, name)
                    raise Closed('changed')
                disposable = fd
            finally:
                if disposable is not None and fs['same'](parent, temporary, disposable):
                    os.unlink(temporary, dir_fd=parent)
                os.fsync(parent)


class Reader:
    def __init__(self, work, password, lease):
        check(single(password), 'password')
        root = str(work.parent)
        env = dict(PATH='/usr/bin:/bin', HOME=root, TMPDIR=root, XDG_CONFIG_HOME=root,
                   COLUMNS='4096', TERM='dumb', LANG='en_US.UTF-8', LC_ALL='en_US.UTF-8')
        self.process = subprocess.Popen([CLI, 'open', str(work)], cwd=root, env=env, bufsize=0,
                                        pass_fds=(lease.fileno(),),
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.prompt = work.name.encode() + b'> '
        try:
            self.receive(b': ', error_stream=True)
            self.send(password)
            self.receive(self.prompt, code='password')
        except Exception:
            self.close()
            raise

    def close(self):
        self.process.stdin.close()
        self.process.stdout.close()
        self.process.stderr.close()
        self.process.wait(timeout=4)

    def send(self, line):
        check(single(line, 8192))
        data = (line + '\n').encode()
        check(self.process.stdin.write(data) == len(data))

    def receive(self, marker, error_stream=False, code='closed'):
        stdout, stderr = self.process.stdout, self.process.stderr
        source = stderr if error_stream else stdout
        body = bytearray()
        until = time.monotonic() + 16
        while not body.endswith(marker):
            readable = select.select([stdout, stderr], [], [], max(0, until - time.monotonic()))[0]
            check(readable, code)
            for stream in readable:
                chunk = os.read(stream.fileno(), 65536)
                check(chunk, code)
                if stream is source:
                    body.extend(chunk)
                    check(len(body) <= 2 * 1024 * 1024)
                else:
                    check(not chunk.strip(), code)
        return bytes(body[:-len(marker)]).decode('utf8')

    def command(self, line, marker=None):
        self.send(line)
        output = self.receive(marker or self.prompt)
        check(output.startswith(line + '\n'))
        return output[len(line)+1:]

    def entries(self):
        lines = self.command('ls -R -f').splitlines()
        # Les groupes vides sont annoncés avec le chemin du groupe.
        names = [s for s in lines if s and not s.endswith('/') and s.split('/')[-1] != '[empty]']
        roots = {s.split('/')[0] for s in lines if s}
        groups = {s[:-1].casefold() for s in lines if s.endswith('/')}
        counts = collections.Counter(s.casefold() for s in names)
        self.reserved = set(counts) | groups
        self.names = [s for s in names if entry(s) and counts[s.casefold()] == 1 and s.casefold() not in groups]
        check(len(names) <= 15000)
        # Les titres ambigus restent indisponibles pour une création, sans
        # être transmis à la fenêtre du Bureau.
        return dict(names=self.names, roots=sorted(roots), skipped=len(names) - len(self.names))

    def read(self, name):
        check(entry(name) and name in self.names)
        output = self.command('show -s -a Title -a Password "' + name + '"')
        parts = output.split('\n')
        check(len(parts) == 3 and parts[0] == name.split('/')[-1] and single(parts[1]) and parts[2] == '', 'entry')
        return parts[1]

    def add(self, name, secret):
        check(entry(name) and '/' not in name and name.casefold() not in self.reserved and single(secret), 'entry')
        check(not self.command('add -p "' + name + '"', b'Enter password for new entry: '))
        self.send(secret)
        check(self.receive(self.prompt).startswith('Successfully added entry '), 'entry')
        listing = self.entries()
        check(name in self.names and self.read(name) == secret, 'entry')
        return listing


def tell(reply):
    print(json.dumps(reply, ensure_ascii=True), flush=True)


def get():
    line = sys.stdin.buffer.readline(65537)
    check(len(line) <= 65536)
    return json.loads(line) if line else None


def clear_sessions(home):
    # Ne jamais parcourir un dossier tiers, un lien ou une session en cours.
    # Le lecteur hérite du verrou jusqu'à sa sortie, même après une panne.
    for path in home.iterdir():
        if not re.fullmatch(r'session-[a-z0-9_]{8}', path.name):
            continue
        try:
            with ExitStack() as stack:
                root = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                stack.callback(os.close, root)
                owner = os.fstat(root)
                if owner.st_uid != os.geteuid() or owner.st_mode & 0o077:
                    continue
                tag = '.bridget-session'
                lease = os.open(tag, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
                stack.callback(os.close, lease)
                info = os.fstat(lease)
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1:
                    continue
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                match = re.fullmatch(rb'bridget-v1\n([a-f0-9]{32}\.kdbx)', os.pread(lease, 128, 0))
                if not match:
                    continue
                name = match[1].decode('ascii')
                if set(os.listdir(root)) != {name, tag}:
                    continue
                fd = os.open(name, fs['FLAGS'], dir_fd=root)
                stack.callback(os.close, fd)
                snapshot(fd)
                if fs['same'](root, name, fd) and fs['same'](root, tag, lease):
                    os.unlink(name, dir_fd=root)
                    os.unlink(tag, dir_fd=root)
                    if os.path.samestat(owner, path.lstat()):
                        path.rmdir()
        except (OSError, Closed):
            continue


def main():
    home = Path.cwd()
    info = home.stat()
    check(info.st_uid == os.geteuid() and not info.st_mode & 0o077, 'file')
    first = get()
    check(first and first['op'] == 'open')
    clear_sessions(home)
    with tempfile.TemporaryDirectory(prefix='session-', dir=home) as tmp, \
            (Path(tmp) / '.bridget-session').open('xb') as lease:
        work = Path(tmp) / (uuid.uuid4().hex + '.kdbx')
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lease.write(b'bridget-v1\n' + work.name.encode('ascii'))
        lease.flush()
        original = Original(first['file'], work, home)
        reader = Reader(work, first.pop('password'), lease)
        try:
            tell(reader.entries())
            while True:
                q = get()
                if not q:
                    break
                original.verify()
                name = q.get('name')
                if q['op'] == 'add':
                    value = reader.add(name, q.pop('value'))
                    tell({'ready': True})
                    check(get() == {'op': 'publish'}, 'changed')
                    original.publish()
                    tell(value)
                elif q['op'] == 'read':
                    secret = reader.read(name)
                    original.verify()
                    tell({'value': secret})
                    del secret
                else:
                    raise Closed('closed')
        finally:
            reader.close()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Ne jamais reprendre le message du lecteur ou une exception système.
        try:
            tell({'error': error.args[0] if isinstance(error, Closed) else 'closed'})
        except Exception:
            pass
