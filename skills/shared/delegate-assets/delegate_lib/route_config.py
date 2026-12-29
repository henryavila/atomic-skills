"""The layered route config every reader resolves the same way.

One resolver for the routes of the delegate runner, read from three kinds of
file, each overriding the one before:

  user           $ATOMIC_SKILLS_HOME/delegate/config.json
  project        <root>/.atomic-skills/delegate.json
  project-local  <root>/.atomic-skills/delegate.local.json

`<root>` is the main checkout and the worktree of `cwd` (inside git), or the
nearest ancestor holding `.atomic-skills` (outside git). A missing file is not
an error; a file that does not follow the schema is, and it stops the command
with exit 2 instead of falling back to a built-in route.

`write_value` and `remove_value` persist one key for one scope: they validate
the whole document before and after the change, write it atomically under a
lock, and leave one `config_change` record in the audit log.

This module imports only `delegate_lib.config` and `delegate_lib.core` so that
`availability.py` can import it later without a cycle.
"""
import fcntl
import json
import os
import tempfile
from pathlib import Path

from delegate_lib.config import (
    ALIASES, EXECUTOR_ROUTES, FAMILIES, HOME, MODELS, OPEN_DESIGN_ROUTE, ORCHESTRATOR,
    REVIEW_PROFILES, REVIEW_ROUTES,
)
from delegate_lib.core import append, common_dir_path, git, now, usage_error


USER_CONFIG = HOME / "delegate" / "config.json"
PROJECT_DIR = ".atomic-skills"
PROJECT_FILE = "delegate.json"
PROJECT_LOCAL_FILE = "delegate.local.json"
CONFIG_VERSION = 1

EXECUTOR_KEYS = ("default", "open_design", *EXECUTOR_ROUTES)
TOP_KEYS = ("version", "orchestrator_family", "executor_routes", "review_routes")


class ConfigError(Exception):
    """A layer that cannot be read or does not follow the schema.

    The message names the file (and the key, for a schema error); the command
    reports it and exits 2.
    """


def project_roots(cwd):
    """The directories whose `.atomic-skills/` belongs to this work.

    Inside git, the main checkout comes first (the parent of a common directory
    named `.git`), then the top level of `cwd`; a linked worktree therefore
    still sees the project files of the main checkout. Deduplicated, and only
    directories that exist. Outside git, the nearest ancestor of `cwd`
    (including `cwd` itself) that holds `.atomic-skills`, or none.
    """
    cwd = Path(cwd).resolve()
    common = common_dir_path(str(cwd))
    candidates = []
    if common:
        common_path = Path(common)
        if common_path.name == ".git":
            candidates.append(common_path.parent)
        top = git(str(cwd), "rev-parse", "--show-toplevel")
        if top:
            candidates.append(Path(top))
    else:
        for candidate in (cwd, *cwd.parents):
            if (candidate / PROJECT_DIR).is_dir():
                return [candidate]
        return []
    roots, seen = [], set()
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
        except OSError:
            continue
        if resolved.is_dir() and str(resolved) not in seen:
            seen.add(str(resolved))
            roots.append(resolved)
    return roots


def layer_files(cwd):
    """Every layer in order, low to high, as `(label, Path)`."""
    roots = project_roots(cwd)
    files = [("user", USER_CONFIG)]
    files += [("project", root / PROJECT_DIR / PROJECT_FILE) for root in roots]
    files += [("project-local", root / PROJECT_DIR / PROJECT_LOCAL_FILE) for root in roots]
    return files


def _copy(value):
    if isinstance(value, dict):
        return {key: _copy(item) for key, item in value.items()}
    if isinstance(value, list):
        return list(value)
    return value


def _merge(base, overlay):
    """Merge two documents: objects key by key, lists and scalars replace."""
    if isinstance(base, dict) and isinstance(overlay, dict):
        merged = dict(base)
        for key, value in overlay.items():
            merged[key] = _merge(merged[key], value) if key in merged else _copy(value)
        return merged
    return _copy(overlay)


def _flatten(document, prefix=""):
    """The leaves of a document as dotted keys."""
    leaves = {}
    for key, value in document.items():
        dotted = f"{prefix}.{key}" if prefix else key
        if isinstance(value, dict):
            leaves.update(_flatten(value, dotted))
        else:
            leaves[dotted] = value
    return leaves


def _parts(raw):
    """The profile names of a route value, or None when it is neither a list
    nor a string. Follows review_routes.route_profiles: a list is joined, a
    string is split on commas, each part stripped and empty parts dropped."""
    if isinstance(raw, list):
        text = ",".join(str(part) for part in raw)
    elif isinstance(raw, str):
        text = raw
    else:
        return None
    return [part.strip() for part in text.split(",") if part.strip()]


def _executor_profiles(raw):
    parts = _parts(raw)
    return None if parts is None else [ALIASES.get(part, part) for part in parts]


def _review_profiles(raw):
    parts = _executor_profiles(raw)
    return None if parts is None else [REVIEW_PROFILES.get(part, part) for part in parts]


def _error(path, key, problem):
    return f"{path}: {key}: {problem}"


def _validate_route(raw, path, key, review):
    errors = []
    profiles = _review_profiles(raw) if review else _executor_profiles(raw)
    if profiles is None:
        return [_error(path, key, "expected a list of profiles or a comma-separated string")]
    if not profiles:
        return [_error(path, key, "empty route")]
    seen = set()
    for profile in profiles:
        if profile in seen:
            errors.append(_error(path, key, f'repeated profile "{profile}"'))
        else:
            seen.add(profile)
    if ORCHESTRATOR in profiles and not review:
        if len(seen) > 1:
            errors.append(_error(path, key, f'"{ORCHESTRATOR}" goes alone in a route'))
        profiles = [profile for profile in profiles if profile != ORCHESTRATOR]
    for profile in profiles:
        if profile not in MODELS:
            errors.append(_error(path, key, f'unknown profile "{profile}"'))
        elif review and not profile.endswith("-review"):
            errors.append(_error(path, key, f'"{profile}" is not a review profile'))
        elif not review and profile.endswith("-review"):
            errors.append(_error(path, key, f'"{profile}" is a review profile, not an executor'))
    return errors


def _validate_routes(value, path, section, allowed, review):
    if not isinstance(value, dict):
        return [_error(path, section, "expected an object of route keys")]
    errors = []
    for key, raw in value.items():
        if key not in allowed:
            errors.append(_error(path, f"{section}.{key}",
                                 f'unknown route key "{key}"; use '
                                 + ", ".join(allowed[:-1]) + " or " + allowed[-1]))
            continue
        errors += _validate_route(raw, path, f"{section}.{key}", review)
    return errors


def _validate_document(document, path):
    """Every schema error of one layer, each naming the file and the key."""
    if not isinstance(document, dict):
        return [_error(path, "<document>", "expected a JSON object")]
    errors = []
    for key in document:
        if key not in TOP_KEYS:
            errors.append(_error(path, key, "unknown key"))
    if "version" in document:
        version = document["version"]
        if type(version) is not int or version != CONFIG_VERSION:
            errors.append(_error(path, "version", f"must be {CONFIG_VERSION}"))
    if "orchestrator_family" in document:
        family = document["orchestrator_family"]
        if family not in FAMILIES:
            errors.append(_error(path, "orchestrator_family",
                                 f'unknown family "{family}"; use one of '
                                 + ", ".join(FAMILIES[:-1]) + " or " + FAMILIES[-1]))
    if "executor_routes" in document:
        errors += _validate_routes(document["executor_routes"], path, "executor_routes",
                                   EXECUTOR_KEYS, review=False)
    if "review_routes" in document:
        errors += _validate_routes(document["review_routes"], path, "review_routes",
                                   ("default", *FAMILIES), review=True)
    return errors


class RouteConfig:
    """The merged route config: where each layer is, where each key came from,
    and the document the getters resolve."""

    def __init__(self, layers, sources, data):
        self.layers = layers
        self.sources = sources
        self.data = data

    def _executor(self, key):
        routes = self.data.get("executor_routes") or {}
        return _executor_profiles(routes[key])

    def _review(self, key):
        routes = self.data.get("review_routes") or {}
        return _review_profiles(routes[key])

    def executor_route(self, role, open_design=False):
        """The route of a role: `open_design` when asked for (then `default`),
        else the role key, then `default`, then the built-in route."""
        routes = self.data.get("executor_routes") or {}
        if open_design:
            if "open_design" in routes:
                return self._executor("open_design")
            if "default" in routes:
                return self._executor("default")
            return list(OPEN_DESIGN_ROUTE)
        if role in routes:
            return self._executor(role)
        if "default" in routes:
            return self._executor("default")
        return list(EXECUTOR_ROUTES[role])

    def executor_source(self, role, open_design=False):
        """The layer that supplied the route `executor_route` resolves, or builtin."""
        routes = self.data.get("executor_routes") or {}
        if open_design:
            key = ("open_design" if "open_design" in routes
                   else "default" if "default" in routes else None)
        else:
            key = role if role in routes else "default" if "default" in routes else None
        if key is None:
            return "builtin"
        return self.sources.get(f"executor_routes.{key}", {}).get("source", "builtin")

    def review_route(self, family):
        """The review route of a family: the family key, else `default`, else
        the built-in route (none for a family the table does not name)."""
        routes = self.data.get("review_routes") or {}
        if family in routes:
            return self._review(family)
        if "default" in routes:
            return self._review("default")
        return list(REVIEW_ROUTES.get(family, []))

    def review_families(self):
        """Every family `route` prints a review route for: the built-in keys,
        then any family a config file names, never `default`."""
        families = list(REVIEW_ROUTES)
        for family in (self.data.get("review_routes") or {}):
            if family != "default" and family not in families:
                families.append(family)
        return families

    def orchestrator_family(self):
        return self.data.get("orchestrator_family") or "anthropic"

    def effective(self):
        """Every known key with the value it resolves to now.

        Chosen by this executor: `effective` follows the same fallbacks as the
        getters, so a configured `default` also shows under each role or family;
        `sources` keeps the direct origin of each key instead.
        """
        out = {}
        out["version"] = self.data.get("version", CONFIG_VERSION)
        out["orchestrator_family"] = self.orchestrator_family()
        routes = self.data.get("executor_routes") or {}
        if "default" in routes:
            out["executor_routes.default"] = self._executor("default")
        out["executor_routes.open_design"] = self.executor_route("implement", open_design=True)
        for role in EXECUTOR_ROUTES:
            out[f"executor_routes.{role}"] = self.executor_route(role)
        reviews = self.data.get("review_routes") or {}
        if "default" in reviews:
            out["review_routes.default"] = self._review("default")
        for family in FAMILIES:
            out[f"review_routes.{family}"] = self.review_route(family)
        return out

    def _source(self, key=None):
        """Where `key` came from, or the builtin entry when no file set it."""
        if key is None:
            return {"source": "builtin", "path": None}
        return self.sources.get(key, {"source": "builtin", "path": None})

    def resolved_sources(self):
        """The layer that really supplied each key of `effective()`.

        Follows exactly the fallbacks of the getters: a key set directly keeps
        its source, a key that fell back to `default` takes the source of
        `default`, and a key with no configured ancestor is `builtin`.
        """
        executor_routes = self.data.get("executor_routes") or {}
        review_routes = self.data.get("review_routes") or {}
        out = {}
        for key in self.effective():
            if key.startswith("executor_routes."):
                name = key.split(".", 1)[1]
                if name in executor_routes:
                    out[key] = self._source(key)
                elif "default" in executor_routes:
                    out[key] = self._source("executor_routes.default")
                else:
                    out[key] = self._source()
            elif key.startswith("review_routes."):
                family = key.split(".", 1)[1]
                if family in review_routes:
                    out[key] = self._source(key)
                elif "default" in review_routes:
                    out[key] = self._source("review_routes.default")
                else:
                    out[key] = self._source()
            else:
                out[key] = self._source(key)
        return out


def _builtins():
    # Chosen by this executor: a family with no REVIEW_ROUTES entry (anthropic)
    # is still listed, with an empty value, so `--all` answers for every family
    # the schema accepts.
    values = {
        "version": CONFIG_VERSION,
        "orchestrator_family": "anthropic",
        "executor_routes.open_design": list(OPEN_DESIGN_ROUTE),
    }
    for role, route in EXECUTOR_ROUTES.items():
        values[f"executor_routes.{role}"] = list(route)
    for family in FAMILIES:
        values[f"review_routes.{family}"] = list(REVIEW_ROUTES.get(family, []))
    return values


def load(cwd=None):
    """Read and validate every existing layer, then merge them.

    One ConfigError joins every error with a newline, so a command reports all
    of them at once. A missing file is not an error.
    """
    cwd = Path.cwd() if cwd is None else Path(cwd)
    layers, errors = [], []
    data: dict = {}
    sources = {}
    for label, path in layer_files(cwd):
        # A path that exists but is not a regular file (a directory, a broken
        # symlink) is an error, never a missing layer.
        exists = path.exists() or path.is_symlink()
        layers.append({"label": label, "path": str(path), "exists": exists})
        if not exists:
            continue
        if not path.is_file():
            errors.append(f"{path}: cannot read: not a regular file")
            continue
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            errors.append(f"{path}: invalid JSON: {exc}")
            continue
        except (OSError, UnicodeDecodeError) as exc:
            errors.append(f"{path}: cannot read: {exc}")
            continue
        errors += _validate_document(document, path)
        if not isinstance(document, dict):
            continue
        data = _merge(data, document)
        for key, _ in _flatten(document).items():
            sources[key] = {"source": label, "path": str(path)}
    if errors:
        raise ConfigError("\n".join(errors))
    for key, _ in _builtins().items():
        sources.setdefault(key, {"source": "builtin", "path": None})
    return RouteConfig(layers, sources, data)


def _format(value):
    return ",".join(value) if isinstance(value, list) else str(value)


SCOPES = ("user", "project", "project-local")
_MISSING = object()


def _top_level(cwd):
    """The top level of `cwd`: git's, or the nearest ancestor holding the tree."""
    cwd = Path(cwd).resolve()
    top = git(str(cwd), "rev-parse", "--show-toplevel")
    if top:
        return Path(top).resolve()
    for candidate in (cwd, *cwd.parents):
        if (candidate / PROJECT_DIR).is_dir():
            return candidate
    # Chosen by this executor: outside git with no `.atomic-skills` ancestor,
    # the project scope is `cwd` itself (the writer creates the tree there).
    return cwd


def scope_path(scope, cwd=None):
    """The file one scope writes to.

    `project` is the top level of `cwd`; `project-local` is the primary
    checkout, the parent of a common directory named `.git`, else that same
    top level. An unknown scope is a usage error that names it.
    """
    cwd = Path.cwd() if cwd is None else Path(cwd)
    if scope == "user":
        return USER_CONFIG
    if scope not in SCOPES:
        usage_error(f"unknown scope {scope!r}; use user, project or project-local")
    top = _top_level(cwd)
    if scope == "project":
        return top / PROJECT_DIR / PROJECT_FILE
    common = common_dir_path(str(cwd))
    main = Path(common).parent if common and Path(common).name == ".git" else top
    return main / PROJECT_DIR / PROJECT_LOCAL_FILE


def split_key(key):
    """`(section, name)` of a dotted route key; None for `orchestrator_family`.

    Chosen by this executor: an unknown key is a usage error that names it,
    before any file is read.
    """
    if key == "orchestrator_family":
        return None
    section, _, name = key.partition(".")
    allowed = EXECUTOR_KEYS if section == "executor_routes" else ("default", *FAMILIES)
    if section in ("executor_routes", "review_routes") and name in allowed:
        return section, name
    usage_error(f"unknown config key {key!r}; use orchestrator_family, "
                "executor_routes.<key> or review_routes.<key>")


def _lookup(document, key):
    if key == "orchestrator_family":
        return document.get(key, _MISSING)
    section, name = key.split(".", 1)
    routes = document.get(section)
    if isinstance(routes, dict) and name in routes:
        return routes[name]
    return _MISSING


def _apply(document, key, value, remove):
    if key == "orchestrator_family":
        if remove:
            document.pop(key, None)
        else:
            document[key] = value
        return
    section, name = key.split(".", 1)
    if remove:
        routes = document.get(section)
        if not isinstance(routes, dict):
            return
        routes.pop(name, None)
        if not routes:
            document.pop(section, None)
        return
    routes = document.get(section)
    if not isinstance(routes, dict):
        routes = {}
        document[section] = routes
    routes[name] = value


def _read_document(path):
    """The document at `path`; an absent file is `{}`.

    A path that exists but cannot be read or parsed is a ConfigError, like a
    layer in `load`.
    """
    if not path.exists() and not path.is_symlink():
        return {}
    if not path.is_file():
        raise ConfigError(f"{path}: cannot read: not a regular file")
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ConfigError(f"{path}: invalid JSON: {exc}")
    except (OSError, UnicodeDecodeError) as exc:
        raise ConfigError(f"{path}: cannot read: {exc}")
    if not isinstance(document, dict):
        raise ConfigError(f"{path}: <document>: expected a JSON object")
    return document


def _check(document, path):
    errors = _validate_document(document, path)
    if errors:
        raise ConfigError("\n".join(errors))


class _FileLock:
    """Exclusive `flock` of `<file>.lock`, like `SlotLock`; the lock file stays."""

    def __init__(self, path):
        self.path = Path(f"{path}.lock")

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.handle = open(self.path, "a+")
        fcntl.flock(self.handle, fcntl.LOCK_EX)
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        try:
            fcntl.flock(self.handle, fcntl.LOCK_UN)
            self.handle.close()
        except (OSError, ValueError):
            pass


def _write_atomic(path, document):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(document, indent=2) + "\n")
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def _record_change(scope, path, key, before, after):
    append({"kind": "config_change", "at": now().isoformat(timespec="seconds"),
            "scope": scope, "path": str(path), "key": key,
            "before": None if before is _MISSING else before, "after": after})


def write_value(scope, key, value, cwd=None):
    """Persist one key in one scope and log the change; returns the file path.

    The file is read, validated, changed, validated again and replaced under
    the lock, so a reader never sees a half-written or invalid document, and an
    invalid hand edit is refused (ConfigError) instead of overwritten. A file
    this creates carries `"version": 1`.
    """
    path = scope_path(scope, cwd)
    split_key(key)
    with _FileLock(path):
        document = _read_document(path)
        if not path.exists() and not path.is_symlink():
            document = {"version": CONFIG_VERSION, **document}
        _check(document, path)
        before = _lookup(document, key)
        _apply(document, key, value, remove=False)
        _check(document, path)
        _write_atomic(path, document)
        _record_change(scope, path, key, before, value)
    return path


def remove_value(scope, key, cwd=None):
    """Remove one key from one scope and log the change; returns the file path.

    A key that is not there is a successful no-op: nothing is written and
    nothing is logged. An invalid file is still refused (ConfigError).
    """
    path = scope_path(scope, cwd)
    split_key(key)
    with _FileLock(path):
        if not path.exists() and not path.is_symlink():
            return path
        document = _read_document(path)
        _check(document, path)
        before = _lookup(document, key)
        if before is _MISSING:
            return path
        _apply(document, key, None, remove=True)
        _check(document, path)
        _write_atomic(path, document)
        _record_change(scope, path, key, before, None)
    return path


def _cli_value(key, raw):
    if key == "orchestrator_family":
        return raw
    # A route is the comma-separated form `config get` prints.
    return ",".join(part.strip() for part in raw.split(",") if part.strip())


def _write_command(a):
    if not a.key:
        usage_error(f"config {a.action} needs a key")
    if not a.scope:
        usage_error(f"config {a.action} needs --scope user, project or project-local")
    if a.action == "set":
        if a.value is None:
            usage_error("config set needs a value")
        write_value(a.scope, a.key, _cli_value(a.key, a.value), a.cwd)
    else:
        remove_value(a.scope, a.key, a.cwd)


def cmd_config(a):
    """`config show|get|check` read the layered config; `set|unset` write it."""
    if a.action in ("set", "unset"):
        _write_command(a)
        return
    config = load(a.cwd)
    if a.action == "check":
        print(f"ok: {sum(1 for layer in config.layers if layer['exists'])} layer(s)")
        return
    effective = config.effective()
    if a.action == "get":
        # Chosen by this executor: a known key with no configured value and no
        # built-in route (executor_routes.default, review_routes.default) is
        # refused like an unknown one.
        if a.key not in effective:
            raise ConfigError(f"unknown key {a.key}")
        print(_format(effective[a.key]))
        return
    if a.json:
        print(json.dumps({"layers": config.layers, "effective": effective,
                          "sources": config.resolved_sources()}, indent=2))
        return
    for layer in config.layers:
        print(f"{layer['label']} {layer['path']} {'present' if layer['exists'] else 'missing'}")
    sources = config.resolved_sources() if a.all else config.sources
    for key, value in effective.items():
        source = sources.get(key, {}).get("source", "builtin")
        if source == "builtin" and not a.all:
            continue
        print(f"{key}: {_format(value)} [{source}]")


def add_config_parser(sub):
    parser = sub.add_parser("config", help="show, read, check or write the layered route config")
    parser.add_argument("action", choices=["show", "get", "check", "set", "unset"])
    parser.add_argument("key", nargs="?", help="get/set/unset: the dotted key")
    parser.add_argument("value", nargs="?", help="set: the value; a route is comma-separated")
    parser.add_argument("--scope", help="set/unset: user, project or project-local")
    parser.add_argument("--cwd", default=".", help="the repository to resolve the project layers for")
    parser.add_argument("--json", action="store_true", help="show: print layers, effective and sources as JSON")
    parser.add_argument("--all", action="store_true", help="show: also print every built-in key")

    def run(a):
        if a.action == "get" and not a.key:
            usage_error("config get needs a key")
        try:
            cmd_config(a)
        except ConfigError as exc:
            usage_error(f"config {exc}")

    parser.set_defaults(f=run)
