import argparse, datetime as dt, json, os, re, subprocess, tempfile

from delegate_lib.config import (
    AGY_MODEL_PATTERNS, AGY_MODELS_TIMEOUT_S, AGY_MODELS_TTL_S, HOME, MODELS,
)
from delegate_lib.core import find_optional, now

# The id list `agy models` answered, kept under the runner home between commands.
CATALOG_FILE = HOME / "delegate" / "agy-models.json"
# The header the CLI prints before the `id<TAB>label` lines.
CATALOG_HEADER = "fetching available models"
# One answer per process: a command resolves every profile against the same list.
_ANSWER: "dict[str, list[str] | None]" = {}
# What `agy models` printed in this process; None when it failed.
_LISTING: "dict[str, str | None]" = {}


def catalog_ttl():
    """How long the cached list is trusted; 0 disables the cache."""
    # Imported here: delegate_lib.process imports slots, which imports this module.
    from delegate_lib.process import duration_arg
    raw = os.environ.get("DELEGATE_MODEL_CATALOG_TTL")
    if raw is None or raw == "":
        return AGY_MODELS_TTL_S
    try:
        ttl = duration_arg(raw)
    except argparse.ArgumentTypeError:
        return AGY_MODELS_TTL_S
    return max(0, ttl)


def parse_models(text):
    """The ids of an `agy models` answer, or None when the text is not a list.

    Every offered model is one `id<TAB>label` line below the fetch header. An
    answer with no such line is unknown, never "nothing offered": an empty
    catalogue would silently retire every Antigravity profile.
    """
    ids = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.lower().startswith(CATALOG_HEADER):
            continue
        parts = line.split("\t", 1)
        if len(parts) < 2 or not parts[0].strip():
            return None
        ids.append(parts[0].strip())
    return ids or None


def fetch_models():
    """Ask the CLI for its catalogue; None when the answer cannot be trusted."""
    listing = _listing()
    return None if listing is None else parse_models(listing)


def agy_signed_in():
    """Whether the Antigravity CLI has a login under this HOME, asked now.

    Signed out, `agy models` only fails, while every other call opens a Google
    login in the browser and waits for it. A background question asks this first.
    """
    return _listing() is not None


def _listing():
    if "text" not in _LISTING:
        _LISTING["text"] = _ask_models()
    return _LISTING["text"]


def _ask_models():
    exe = find_optional("agy")
    if not exe:
        return None
    try:
        done = subprocess.run([exe, "models"], stdin=subprocess.DEVNULL, capture_output=True,
                              text=True, errors="replace", cwd=tempfile.gettempdir(),
                              timeout=AGY_MODELS_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout if done.returncode == 0 else None


def _cached(now_dt, ttl):
    if ttl <= 0:
        return None
    try:
        data = json.loads(CATALOG_FILE.read_text())
        fetched = dt.datetime.fromisoformat(data["at"])
        ids = data["models"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids):
        return None
    if fetched.tzinfo is None:
        fetched = fetched.replace(tzinfo=dt.timezone.utc)
    age = (now_dt - fetched.astimezone(dt.timezone.utc)).total_seconds()
    return ids if 0 <= age < ttl else None


def _cache(ids, now_dt):
    try:
        CATALOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        CATALOG_FILE.write_text(json.dumps(
            {"at": now_dt.isoformat(timespec="seconds"), "models": ids}))
    except OSError:
        pass


def agy_models(now_dt=None):
    """The ids `agy models` offers now, or None when that is unknown.

    The list is cached for `DELEGATE_MODEL_CATALOG_TTL` (default 6 h; 0 turns
    the cache off) and read once per process.
    """
    if "value" in _ANSWER:
        return _ANSWER["value"]
    now_dt = now_dt or now()
    ttl = catalog_ttl()
    ids = _cached(now_dt, ttl)
    if ids is None:
        ids = fetch_models()
        if ids is not None and ttl > 0:
            _cache(ids, now_dt)
    _ANSWER["value"] = ids
    return ids


def _version_keys(version):
    """The `*` part as a tuple of integers, or None when it is not one."""
    try:
        return tuple(int(part) for part in re.split(r"[-.]", version) if part != "")
    except ValueError:
        return None


def _wildcard_match(pattern, model_id):
    """What the single `*` of `pattern` matched in `model_id`, or None."""
    prefix, suffix = pattern.split("*", 1)
    if not model_id.startswith(prefix) or not model_id.endswith(suffix):
        return None
    end = len(model_id) - len(suffix) if suffix else len(model_id)
    return model_id[len(prefix):end]


def resolve_model(profile, offered):
    """The model id `profile` launches, given the catalogue (`None` = unknown).

    None means the catalogue knows the profile's pattern is no longer offered;
    an unknown catalogue always gives the fallback id the profile declares.
    """
    pattern = AGY_MODEL_PATTERNS.get(profile)
    if pattern is None:
        return MODELS[profile][1]
    if offered is None:
        return MODELS[profile][1]
    best = None
    for model_id in offered:
        version = _wildcard_match(pattern, model_id)
        key = _version_keys(version) if version else None
        if key is None:
            continue
        if best is None or key > best[0]:
            best = (key, model_id)
    return best[1] if best else None


def model_for(profile):
    """The model id this profile launches now; None when it is not offered."""
    return resolve_model(profile, agy_models())
