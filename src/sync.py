"""Create and reconcile filtered workspace snapshots without extracting archives."""
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys
import tarfile
import tempfile

LIMIT = 25 * 1024 * 1024
EXCLUDED = {".git", ".boat", "node_modules", ".next", "target"}


def git(cwd, *args, **kwargs):
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    return subprocess.run(["git", "-C", str(cwd), *args], env=env, capture_output=True, **kwargs)


def allowed(name, include_env):
    path = PurePosixPath(name)
    return (name not in {"", "."} and "\0" not in name and not path.is_absolute() and path.as_posix() == name
            and "\\" not in name and all(part not in {"..", "."}
            and part.lower() not in EXCLUDED
            and (include_env or not part.lower().startswith(".env")) for part in path.parts))


def entry(root, name):
    path = root
    for part in PurePosixPath(name).parts:
        path /= part
        try:
            info = path.lstat()
        except (FileNotFoundError, NotADirectoryError):
            return None, None
        if stat.S_ISLNK(info.st_mode):
            return None, "blocked"
    if not stat.S_ISREG(info.st_mode) or info.st_size > LIMIT:
        return None, "blocked"
    with path.open("rb") as file:
        data = file.read(LIMIT + 1)
    if len(data) > LIMIT:
        return None, "blocked"
    return data, [hashlib.sha256(data).hexdigest(), bool(info.st_mode & stat.S_IXUSR)]


def candidates(root, mode, include_env):
    repository = mode == "git" and git(root, "rev-parse", "--is-inside-work-tree").stdout.strip() == b"true"
    if repository:
        listed = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".", check=True)
        names = {os.fsdecode(name) for name in listed.stdout.split(b"\0") if name}
    else:
        names = set()
        for base, dirs, files in os.walk(root):
            dirs[:] = [name for name in dirs if allowed((Path(base) / name).relative_to(root).as_posix(), include_env)
                       and not (Path(base) / name).is_symlink()]
            dirs[:] = [name for name in dirs if not (Path(base) / name / ".git").exists()]
            names.update((Path(base) / name).relative_to(root).as_posix() for name in files)
    return filter_ignored(root, sorted(name for name in names if allowed(name, include_env)), repository)


def filter_ignored(root, names, repository):
    if not names:
        return names

    with tempfile.TemporaryDirectory() as scratch:
        args = []
        if not repository:
            store = Path(scratch) / "git"
            git(root, "init", "--bare", "--quiet", str(store), check=True)
            args = ["--git-dir", str(store), "--work-tree", str(root)]
        ignored = git(root, *args, "check-ignore", "--no-index", "-z", "--stdin",
                      input=b"".join(os.fsencode(name) + b"\0" for name in names))
        if ignored.returncode not in {0, 1}:
            raise RuntimeError("git check-ignore failed")
        excluded = {os.fsdecode(name) for name in ignored.stdout.split(b"\0")}
    return [name for name in names if name not in excluded]


def pack(root, mode, include_env, destination, prior, delta_only, index_only=False):
    index = {}
    with tarfile.open(destination, "w:gz") as archive:
        for name in candidates(root, mode, include_env):
            data, fingerprint = entry(root, name)
            if data is None:
                continue
            index[name] = fingerprint
            if not index_only and (not delta_only or fingerprint != prior.get(name)):
                add(archive, "files/" + name, data)
        # Existing excluded/oversized paths must not masquerade as deletions.
        blocked = [name for name in prior.keys() - index.keys()
                   if os.path.lexists(root / name)]
        add(archive, "manifest.json", json.dumps({"files": index, "blocked": blocked}, sort_keys=True).encode())


def add(archive, name, data):
    member = tarfile.TarInfo(name)
    member.size = len(data)
    archive.addfile(member, io.BytesIO(data))


class Bundle:
    def __init__(self, path, include_env):
        self.archive = tarfile.open(path, "r:gz")
        self.includes = include_env
        self.members = {}
        for member in self.archive:
            if (not member.isfile() or member.name in self.members or member.size > LIMIT
                    or (member.name != "manifest.json" and
                        (not member.name.startswith("files/") or not allowed(member.name[6:], include_env)))):
                raise RuntimeError("Invalid sync archive entry")
            self.members[member.name] = member
        self.manifest = json.loads(self.read("manifest.json"))
        if any(not allowed(name, include_env) for name in [*self.manifest["files"], *self.manifest["blocked"]]):
            raise RuntimeError("Invalid sync path")

    def read(self, name):
        return self.archive.extractfile(self.members[name]).read()

    def data(self, name):
        data = self.read("files/" + name)
        if hashlib.sha256(data).hexdigest() != self.manifest["files"][name][0]:
            raise RuntimeError("Sync checksum mismatch")
        return data


def delta(source, previous, destination):
    current = source.manifest["files"]
    with tarfile.open(destination, "w:gz") as archive:
        for name in current:
            if current[name] != previous.get(name):
                add(archive, "files/" + name, source.data(name))
        add(archive, "manifest.json", json.dumps(source.manifest, sort_keys=True).encode())


def safe_target(root, name):
    target = root / name
    for parent in target.parents:
        if parent == root:
            break
        if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
            return False
        if (parent / ".git").exists():
            return False
    return not target.is_symlink() and not target.is_dir()


def atomic_write(target, data, executable):
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        mode = stat.S_IMODE(target.lstat().st_mode) & 0o666
    except FileNotFoundError:
        mode = 0o644
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(data)
            file.close()
            temporary.chmod(mode | (0o111 if executable else 0))
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)


def conflict_patch(cwd, session, base, incoming, changes):
    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch)
        for branch in ["before", "boat"]:
            (root / branch).mkdir()
        for name in changes:
            for branch, bundle in [("before", base), ("boat", incoming)]:
                if bundle and name in bundle.manifest["files"]:
                    atomic_write(root / branch / name, bundle.data(name), bundle.manifest["files"][name][1])
        result = git(root, "diff", "--no-index", "--binary", "--", "before", "boat")
        if result.returncode not in {0, 1}:
            raise RuntimeError("Could not generate conflict patch")
        for folder in [cwd / ".boat", cwd / ".boat/conflicts"]:
            if folder.is_symlink():
                raise RuntimeError("Conflict directory is a symlink")
        path = cwd / ".boat/conflicts" / (session + ".patch")
        if path.is_symlink():
            raise RuntimeError("Conflict patch path is a symlink")
        if path.exists() and path.read_bytes() != result.stdout:
            suffix = hashlib.sha256(result.stdout).hexdigest()[:12]
            path = path.with_name(f"{session}-{suffix}.patch")
        atomic_write(path, result.stdout, False)
        return str(path.relative_to(cwd))


def merge_text(before, current, remote):
    if any(data is None or b"\0" in data for data in (before, current, remote)):
        return None
    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch)
        for name, data in [("local", current), ("base", before), ("remote", remote)]:
            (root / name).write_bytes(data)
        result = git(root, "merge-file", "-p", "local", "base", "remote")
        return result.stdout if result.returncode == 0 else None


def apply(root, incoming, previous, base=None, session=None, mode="git"):
    target = incoming.manifest["files"]
    changes = sorted(name for name in previous.keys() | target.keys()
                     if previous.get(name) != target.get(name) and name not in incoming.manifest["blocked"])
    repository = mode == "git" and git(root, "rev-parse", "--is-inside-work-tree").stdout.strip() == b"true"
    eligible = set(filter_ignored(root, changes, repository)) if base else set(changes)
    planned = []
    for name in changes:
        original, observed = entry(root, name)
        desired = target.get(name)
        if observed == desired:
            continue
        remote = incoming.data(name) if desired else None
        executable = desired and desired[1]
        safe = name in eligible and safe_target(root, name) and observed != "blocked"
        if safe and observed != previous.get(name):
            prior = previous.get(name)
            if base and prior and observed and desired and (observed[1] == prior[1] or desired[1] == prior[1] or observed[1] == desired[1]):
                remote = merge_text(base.data(name), original, remote)
                executable = desired[1] if desired[1] != prior[1] else observed[1]
                safe = remote is not None
            else:
                safe = False
        if not safe:
            if not base:
                raise RuntimeError(f"Remote workspace changed during sync: {name}")
            return conflict_patch(root, session, base, incoming, changes)
        planned.append((name, original, observed, remote, executable))

    completed = []
    try:
        for name, original, observed, remote, executable in planned:
            if not safe_target(root, name) or entry(root, name)[1] != observed:
                raise RuntimeError(f"Workspace changed during sync: {name}")
            if remote is None:
                (root / name).unlink()
            else:
                atomic_write(root / name, remote, executable)
            completed.append((name, original, observed, remote, executable))
    except Exception:
        for name, original, observed, remote, executable in reversed(completed):
            expected = [hashlib.sha256(remote).hexdigest(), bool(executable)] if remote is not None else None
            if not safe_target(root, name) or entry(root, name)[1] != expected:
                continue
            if original is None:
                (root / name).unlink()
            else:
                atomic_write(root / name, original, observed[1])
        raise
    return None


def main():
    action, cwd, mode, env, *args = sys.argv[1:]
    root = Path(cwd).resolve(strict=True)
    include_env = env == "true"
    if action in {"capture", "index"}:
        destination, *rest = args
        previous = Bundle(rest[0], include_env).manifest["files"] if rest else {}
        pack(root, mode, include_env, destination, previous, bool(rest), action == "index")
    elif action == "checkpoint":
        names = Bundle(args[0], include_env).manifest["files"]
        with tempfile.TemporaryDirectory() as scratch:
            env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
            env.update(GIT_INDEX_FILE=str(Path(scratch) / "index"), GIT_LITERAL_PATHSPECS="1")
            def run(*args, **kwargs):
                return subprocess.run(["git", "-C", str(root), "-c", "core.hooksPath=/dev/null", *args],
                                      check=True, env=env, capture_output=True, **kwargs).stdout.strip()
            run("read-tree", "--empty")
            if names:
                run("add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul",
                    input=b"".join(os.fsencode(name) + b"\0" for name in names))
            tree = run("write-tree").decode()
            previous = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD^{tree}"], capture_output=True)
            if previous.returncode or previous.stdout.strip().decode() != tree:
                commit = run("-c", "user.name=Boat ACP", "-c", "user.email=acp@localhost",
                             "commit-tree", tree, "-m", "Workspace sync").decode()
                run("update-ref", "HEAD", commit)
            subprocess.run(["git", "-C", str(root), "read-tree", tree], check=True, capture_output=True)
    elif action in {"manifest", "hash"}:
        # Include the newline to match the exact manifest returned by the local helper.
        manifest = json.dumps(Bundle(args[0], include_env).manifest["files"], sort_keys=True) + "\n"
        if action == "manifest":
            print(manifest, end="")
        else:
            print(hashlib.sha256(manifest.encode()).hexdigest())
    elif action == "delta":
        source, previous, destination = args
        delta(Bundle(source, include_env), Bundle(previous, include_env).manifest["files"], destination)
    elif action == "apply":
        incoming, prior, *rest = args
        baseline = Bundle(prior, include_env)
        patch = Bundle(incoming, include_env)
        conflict = apply(root, patch, baseline.manifest["files"], baseline if rest else None, rest[0] if rest else None, mode)
        synchronized = False
        if rest and not conflict:
            with tempfile.TemporaryDirectory() as scratch:
                index = Path(scratch) / "index.tar.gz"
                pack(root, mode, include_env, index, {}, False, True)
                synchronized = Bundle(index, include_env).manifest["files"] == patch.manifest["files"]
        print(json.dumps({"conflict": conflict, "synchronized": synchronized}))
    else:
        raise RuntimeError("Unknown sync action")


if __name__ == "__main__":
    main()
