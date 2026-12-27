"""Paths under the atomic home, the project registry and atomic file writes."""

import json
import os
import re
import tempfile
from pathlib import Path


SCHEMA_VERSION = 1
ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}\Z")
OUTPUT_NAMES = ("projetos", "marcos", "execucoes", "alertas")
REF_RE = re.compile(r"[A-Za-z0-9._][A-Za-z0-9._/-]*\Z")
# The folder that holds progress.py: delegate.py and the service read from it.
ASSETS_DIR = Path(__file__).resolve().parent.parent
PROGRESS_SCRIPT = ASSETS_DIR / "progress.py"


def atomic_home():
    value = os.environ.get("ATOMIC_SKILLS_HOME")
    return Path(value) if value else Path.home() / ".atomic-skills"


def registry_path():
    return atomic_home() / "progress" / "projects.json"


def default_out_dir():
    return Path.home() / ".aideck" / "consumers" / "painel" / "data"


def telemetry_log():
    return atomic_home() / "delegate" / "runs.jsonl"


def write_atomic(path, data):
    """Write bytes to `path` through a temp file in the same directory."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def encode_json(value, indent=2):
    return (json.dumps(value, ensure_ascii=False, indent=indent) + "\n").encode("utf-8")


def write_json_if_changed(path, value):
    """Write `value` only when its bytes differ; return True when written."""
    path = Path(path)
    data = encode_json(value)
    try:
        if path.read_bytes() == data:
            return False
    except OSError:
        pass
    write_atomic(path, data)
    return True


def valid_ref(ref):
    """A ref that can never be read as a git option."""
    return isinstance(ref, str) and bool(REF_RE.fullmatch(ref))


def load_registry():
    path = registry_path()
    if not path.exists():
        return {
            "schemaVersion": SCHEMA_VERSION,
            "projects": [],
            "alerts": [],
            "invalid": [],
        }
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("projects"), list):
        raise ValueError("registry is not an object with a projects array")
    projects = []
    alerts = []
    invalid = []
    for index, item in enumerate(data["projects"]):
        path_value = item.get("path") if isinstance(item, dict) else None
        ref = item.get("ref") if isinstance(item, dict) else None
        name = Path(path_value).name if isinstance(path_value, str) and path_value else ""
        if not isinstance(path_value, str) or not path_value:
            alerts.append({
                "projeto": name,
                "tipo": "registro_invalido",
                "detalhe": "projects[%d]: path ausente ou inválido" % index,
            })
            invalid.append((index, item))
            continue
        if not valid_ref(ref):
            alerts.append({
                "projeto": name,
                "tipo": "registro_invalido",
                "detalhe": "projects[%d]: ref inválida %r" % (index, ref),
            })
            invalid.append((index, item))
            continue
        entry = {"path": path_value, "ref": ref}
        stored_id = item.get("id")
        if isinstance(stored_id, str) and ID_RE.fullmatch(stored_id):
            entry["id"] = stored_id
        projects.append(entry)
    return {
        "schemaVersion": SCHEMA_VERSION,
        "projects": projects,
        "alerts": alerts,
        "invalid": invalid,
    }


def save_registry(projects, invalid=()):
    entries = list(projects)
    for index, item in sorted(invalid, key=lambda pair: pair[0]):
        entries.insert(min(index, len(entries)), item)
    write_atomic(
        registry_path(),
        encode_json({"schemaVersion": SCHEMA_VERSION, "projects": entries}),
    )


def resolve_project(path):
    return str(Path(path).expanduser().resolve())
