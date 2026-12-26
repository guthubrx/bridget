"""Accès à un seul fichier, relatif aux descripteurs du projet. Aucune commande externe."""
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import stat
import sys
import uuid
from contextlib import ExitStack

LIMIT = 512 * 1024
CONFLICT = "Le fichier a changé. Comparez les versions avant d’enregistrer."
INVALID = "Choisissez un fichier texte ordinaire du projet, sans lien ni dossier caché."
REFUSED = "Le poste ne peut pas conserver les droits ou remplacer ce fichier en sécurité. Copiez le texte."
FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class Refusal(Exception):
    pass


def check(ok, reason=INVALID):
    if not ok:
        raise Refusal(reason)


def subdirectory(stack, root, components):
    check(os.path.isabs(root) and os.path.realpath(root) == root)
    parent = os.open('/', FLAGS | os.O_DIRECTORY)
    stack.callback(os.close, parent)
    for part in root.split('/')[1:] + components:
        check(part not in ('', '.', '..'))
        parent = os.open(part, FLAGS | os.O_DIRECTORY, dir_fd=parent)
        stack.callback(os.close, parent)
    return parent


def read(fd):
    info = os.fstat(fd)
    check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    check(info.st_size <= LIMIT, "Fichier de plus de 512 Kio. Ouvrez-le dans le volet Fichiers.")
    data = os.pread(fd, LIMIT + 1, 0)
    check(len(data) == info.st_size, CONFLICT)
    check(b'\0' not in data)
    return info, data


def revision(q, info, data):
    ident = [q['id'], q['path'], q.get('variant'), info.st_dev, info.st_ino, info.st_mtime_ns, info.st_uid, info.st_gid, info.st_mode]
    return hashlib.sha256(json.dumps(ident).encode() + b'\0' + data).hexdigest()


def editable(info, raw):
    return (info.st_uid == os.geteuid() and bool(info.st_mode & stat.S_IWUSR)
            and not info.st_mode & 0o7000 and '\r' not in raw.replace('\r\n', '')
            and ('\r\n' not in raw or '\n' not in raw.replace('\r\n', '')))


def metadata(source, target, info):
    if sys.platform == 'darwin':
        # COPYFILE_ACL, COPYFILE_STAT et COPYFILE_XATTR, sans les octets du fichier.
        check(ctypes.CDLL(None).fcopyfile(source, target, None, 7) == 0, REFUSED)
    else:
        if os.fstat(target).st_gid != info.st_gid:
            os.fchown(target, -1, info.st_gid)
        for key in os.listxattr(source):
            os.setxattr(target, key, os.getxattr(source, key))
    os.fchmod(target, stat.S_IMODE(info.st_mode))
    out = os.fstat(target)
    check((out.st_mode, out.st_uid, out.st_gid) == (info.st_mode, info.st_uid, info.st_gid), REFUSED)


def exchange(parent, a, b):
    # RENAME_EXCHANGE (Linux) et RENAME_SWAP (Darwin) valent tous les deux 2.
    fn = getattr(ctypes.CDLL(None), 'renameatx_np' if sys.platform == 'darwin' else 'renameat2', None)
    check(fn and fn(parent, os.fsencode(a), parent, os.fsencode(b), 2) == 0, REFUSED)


def same(parent, name, fd):
    try:
        return os.path.samestat(os.stat(name, dir_fd=parent, follow_symlinks=False), os.fstat(fd))
    except OSError:
        return False


def reserve(q):
    identity = json.dumps([q['id'], q['path']]).encode()
    return '.bridget-' + hashlib.sha256(identity).hexdigest()[:20] + '-'


def matches(prefix, name):
    return (isinstance(name, str) and name.startswith(prefix)
            and len(name) == len(prefix) + 32 and all(c in '0123456789abcdef' for c in name[-32:]))


def variants(q, parent):
    prefix = reserve(q)
    result = []
    try:
        with os.scandir(parent) as entries:
            for entry in entries:
                if not matches(prefix, entry.name):
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1:
                    result.append({'name': entry.name, 'modified': int(info.st_mtime * 1000)})
                    if len(result) == 32:
                        break
    except PermissionError:
        pass
    return sorted(result, key=lambda row: row['modified'], reverse=True)


def sync_file(fd):
    os.fsync(fd)
    if sys.platform == 'darwin' and hasattr(fcntl, 'F_FULLFSYNC'):
        try:
            fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
        except OSError as error:
            if error.errno not in (errno.ENOTSUP, errno.EINVAL):
                raise


def replace(q, parent, name, fd, info, data, raw, authorize):
    check(editable(info, raw), REFUSED)
    check(revision(q, info, data) == q['revision'], CONFLICT)
    text = q['text'].replace('\n', '\r\n' if '\r\n' in raw else '\n')
    updated = (b'\xef\xbb\xbf' if data.startswith(b'\xef\xbb\xbf') else b'') + text.encode()
    check(len(updated) <= LIMIT, "Le fichier dépasserait 512 Kio.")
    alt = reserve(q) + uuid.uuid4().hex
    dst = os.open(alt, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_RDWR, 0o600, dir_fd=parent)
    disposable = dst
    try:
        check(os.write(dst, updated) == len(updated), REFUSED)
        metadata(fd, dst, info)
        # fcopyfile peut restaurer la date d'origine. Signaler l'édition aux observateurs.
        os.utime(dst, None)
        sync_file(dst)
        authorize()
        with ExitStack() as check_stack:
            again = subdirectory(check_stack, q['root'], q['path'].split('/')[:-1])
            check(os.path.samestat(os.fstat(again), os.fstat(parent)) and
                  same(parent, name, fd) and same(parent, alt, dst) and
                  revision(q, *read(fd)) == q['revision'], CONFLICT)
        exchange(parent, alt, name)
        disposable = None
        try:
            check(same(parent, alt, fd) and same(parent, name, dst), CONFLICT)
            check(revision(q, *read(fd)) == q['revision'], CONFLICT)
            out, saved = read(dst)
            check(saved == updated, CONFLICT)
        except (OSError, Refusal):
            # Le nom public a pu être ouvert et réécrit, même sans changement
            # d'inode. Conserver les deux variantes dans tous les cas litigieux.
            try:
                if same(parent, name, dst) and read(dst)[1] == updated:
                    exchange(parent, alt, name)
            except (OSError, Refusal):
                pass
            raise Refusal("Écritures concurrentes. Vérifiez le fichier et la variante " + alt + " dans le même dossier.")
        disposable = fd
        return {'revision': revision(q, out, saved)}
    finally:
        try:
            if disposable is not None and same(parent, alt, disposable):
                os.unlink(alt, dir_fd=parent)
            os.fsync(parent)
        finally:
            os.close(dst)


def permission():
    print('ready', flush=True)
    check(sys.stdin.readline().strip() == 'commit', "Le droit de modifier ce fichier a changé. Vérifiez le projet.")


def main(q, authorize=permission):
    parts = q['path'].split('/')
    check(all(part and not part.startswith('.') for part in parts))
    with ExitStack() as stack:
        parent = subdirectory(stack, q['root'], parts[:-1])
        name = parts[-1]
        if 'variant' in q:
            check('text' not in q and matches(reserve(q), q['variant']))
            name = q['variant']
        fd = os.open(name, FLAGS, dir_fd=parent)
        stack.callback(os.close, fd)
        info, data = read(fd)
        check('variant' not in q or info.st_uid == os.geteuid())
        raw = data.decode('utf-8-sig')
        if 'text' in q:
            return replace(q, parent, name, fd, info, data, raw, authorize)
        return {'revision': revision(q, info, data), 'text': raw.replace('\r\n', '\n'),
                'variants': [] if 'variant' in q else variants(q, parent),
                'writable': 'variant' not in q and editable(info, raw)}


if __name__ == '__main__':
    try:
        print(json.dumps(main(json.loads(sys.stdin.readline())), ensure_ascii=False))
    except Refusal as error:
        print(json.dumps({'error': str(error)}))
    except UnicodeError:
        print(json.dumps({'error': "Ce fichier n’est pas un texte UTF-8."}))
    except FileNotFoundError:
        print(json.dumps({'error': "Fichier introuvable sur ce poste. Vérifiez le chemin dans le projet."}))
    except (OSError, ValueError):
        print(json.dumps({'error': "Fichier inaccessible. Vérifiez le chemin, les droits et l’espace sur le poste."}))
