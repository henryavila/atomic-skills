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

This module imports only `delegate_lib.config` and `delegate_lib.core` so that
`availability.py` can import it later without a cycle.
"""
import json
from pathlib import Path

from delegate_lib.config import (
    ALIASES, EXECUTOR_ROUTES, FAMILIES, HOME, MODELS, OPEN_DESIGN_ROUTE,
    REVIEW_PROFILES, REVIEW_ROUTES,
)
from delegate_lib.core import common_dir_path, git, usage_error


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

    def review_route(self, family):
        """The review route of a family: the family key, else `default`, else
        the built-in route (none for a family the table does not name)."""
        routes = self.data.get("review_routes") or {}
        if family in routes:
            return self._review(family)
        if "default" in routes:
            return self._review("default")
        return list(REVIEW_ROUTES.get(family, []))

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
    data, sources = {}, {}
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


def cmd_config(a):
    """`config show|get|check`: read-only views of the layered route config."""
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
                          "sources": config.sources}, indent=2))
        return
    for layer in config.layers:
        print(f"{layer['label']} {layer['path']} {'present' if layer['exists'] else 'missing'}")
    for key, value in effective.items():
        source = config.sources.get(key, {}).get("source", "builtin")
        if source == "builtin" and not a.all:
            continue
        print(f"{key}: {_format(value)} [{source}]")


def add_config_parser(sub):
    parser = sub.add_parser("config", help="show, read or check the layered route config")
    parser.add_argument("action", choices=["show", "get", "check"])
    parser.add_argument("key", nargs="?", help="get: the dotted key to print")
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
