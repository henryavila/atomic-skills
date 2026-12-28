"""Paths, state, manifest and launchd files of the macOS panel service."""

import hashlib
import json
import os
import plistlib
import re
import shutil
import sys
from pathlib import Path

from progress_panel import PANEL_WATCH_INTERVAL, PanelError

from progress_lib.registry import (
    OUTPUT_NAMES, PROGRESS_SCRIPT, atomic_home, encode_json, load_registry, write_atomic,
)
from progress_lib.model import load_project
from progress_lib.collect import find_delegate


PANEL_WATCH_LABEL = "com.atomic-skills.progress.watch"
PANEL_SERVICE_LABEL = "com.atomic-skills.progress.panel"
PANEL_SCHEMA_VERSION = 1
DEFAULT_PANEL_PORT = 7777
PANEL_OUTPUT_NAMES = OUTPUT_NAMES


def panel_home():
    return Path.home() / ".aideck" / "consumers" / "painel"


def panel_manifest_path():
    return panel_home() / "manifest.yaml"


def panel_data_dir():
    return panel_home() / "data"


def panel_progress_dir():
    return atomic_home() / "progress"


def panel_state_path():
    return panel_progress_dir() / "panel.json"


def panel_logs_dir():
    return panel_progress_dir() / "logs"


def panel_launch_agents_dir():
    return Path.home() / "Library" / "LaunchAgents"


def panel_plist_path(label):
    return panel_launch_agents_dir() / ("%s.plist" % label)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    return sha256_bytes(Path(path).read_bytes())


def load_panel_state():
    path = panel_state_path()
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PanelError("cannot read %s: %s" % (path, exc))
    if not isinstance(data, dict):
        raise PanelError("%s is not a JSON object" % path)
    return data


def save_panel_state(state):
    write_atomic(panel_state_path(), encode_json(state))


def _absolute(path):
    return str(Path(path).expanduser().absolute())


def _protected_dir(path):
    """Only the four panel directories may ever be recorded as created."""
    value = _absolute(path)
    recordable = {
        _absolute(panel_home()),
        _absolute(panel_data_dir()),
        _absolute(panel_progress_dir()),
        _absolute(panel_logs_dir()),
    }
    return value not in recordable


def ensure_panel_dir(path, created_dirs):
    path = Path(path)
    if path.exists():
        if not path.is_dir():
            raise PanelError("%s exists and is not a directory" % path)
        return
    missing = []
    probe = path
    while not probe.exists():
        missing.append(probe)
        parent = probe.parent
        if parent == probe:
            break
        probe = parent
    path.mkdir(parents=True, exist_ok=True)
    for created in reversed(missing):
        if not _protected_dir(created):
            created_dirs.append(_absolute(created))


def remove_panel_dirs(created_dirs):
    """Remove the recorded directories; return those that could not go."""
    left = []
    for value in sorted(
        set(created_dirs or []),
        key=lambda item: len(Path(item).parts),
        reverse=True,
    ):
        path = Path(value)
        try:
            path.rmdir()
        except FileNotFoundError:
            continue
        except OSError as exc:
            left.append((path, exc))
    return left


def report_left_dirs(left):
    for path, exc in left:
        print(
            "progress panel: left %s: %s" % (path, exc),
            file=sys.stderr,
        )


def panel_state_file_paths():
    return {
        str(panel_manifest_path()),
        str(panel_plist_path(PANEL_WATCH_LABEL)),
        str(panel_plist_path(PANEL_SERVICE_LABEL)),
    }


def panel_state_dir_paths():
    return {
        str(panel_home()),
        str(panel_data_dir()),
        str(panel_progress_dir()),
        str(panel_logs_dir()),
    }


def validate_panel_state(state):
    """Refuse a state that names anything install did not compute."""
    if not isinstance(state, dict):
        raise PanelError("panel.json is not a JSON object")
    files = state.get("files")
    if not isinstance(files, dict):
        raise PanelError("panel.json: files is not an object")
    allowed_files = panel_state_file_paths()
    for key in files:
        if not isinstance(key, str) or key not in allowed_files:
            raise PanelError(
                "panel.json: files contains an unexpected path: %s" % (key,)
            )
    dirs = state.get("createdDirs")
    if not isinstance(dirs, list):
        raise PanelError("panel.json: createdDirs is not a list")
    allowed_dirs = {_absolute(item) for item in panel_state_dir_paths()}
    for entry in dirs:
        if not isinstance(entry, str):
            raise PanelError(
                "panel.json: createdDirs contains a non-string entry: %r"
                % (entry,)
            )
        if entry not in allowed_dirs:
            raise PanelError(
                "panel.json: createdDirs contains an unexpected directory: %s"
                % entry
            )
    return state


def panel_symlink_refusal():
    candidates = [
        panel_home(),
        panel_data_dir(),
        panel_progress_dir(),
        panel_logs_dir(),
    ]
    candidates.extend(
        panel_data_dir() / ("%s.json" % name) for name in PANEL_OUTPUT_NAMES
    )
    candidates.extend([
        panel_manifest_path(),
        panel_plist_path(PANEL_WATCH_LABEL),
        panel_plist_path(PANEL_SERVICE_LABEL),
    ])
    for item in candidates:
        if item.is_symlink():
            return "%s is a symlink; refusing to touch it" % item
    return None


def panel_bootstrap_command(label):
    return "launchctl bootstrap gui/%d %s" % (
        os.getuid(), panel_plist_path(label),
    )


def panel_views():
    try:
        projects = load_registry()["projects"]
    except (OSError, ValueError):
        return []
    views = []
    for project in projects:
        view = load_project(
            project["path"], project["ref"], stored_id=project.get("id")
        )
        if view.valid and view.data is not None:
            views.append(view)
    return views


_MANIFEST_ESCAPE_RE = re.compile("[\\x7f-\\x9f\\u2028\\u2029\\ud800-\\udfff]")


def manifest_quote(value):
    """JSON-quote a manifest value, escaping characters YAML would misread."""
    text = json.dumps(value, ensure_ascii=False)
    return _MANIFEST_ESCAPE_RE.sub(
        lambda match: "\\u%04x" % ord(match.group(0)), text
    )


def render_manifest():
    lines = [
        "schemaVersion: '0.1'",
        "id: painel",
        "mcpNamespace: painel",
        "title: 'Painel de projetos'",
        "locale: pt-BR",
        "icon: 'mdi:view-dashboard'",
        "dataSources:",
        "  - { id: projetos, path: data/projetos.json, format: json }",
        "  - { id: marcos, path: data/marcos.json, format: json }",
        "  - { id: execucoes, path: data/execucoes.json, format: json }",
        "  - { id: alertas, path: data/alertas.json, format: json }",
        "pages:",
        "  - slug: panorama",
        "    title: Panorama",
        "    icon: 'mdi:view-dashboard'",
        "    default: true",
        "    layout: sections",
        "    sections:",
        "      - title: Projetos",
        "        columns: 12",
        "        widgets:",
        "          - widget: progress-bar",
        "            colSpan: 12",
        "            source: { ref: projetos }",
        "            config: { title: 'Progresso por projeto', labelField: nome, valueField: feito, maxField: total, valueTextField: resumo, captionField: legenda, unit: projetos, footer: false }",
        "      - title: Agora",
        "        columns: 12",
        "        widgets:",
        "          - widget: table",
        "            colSpan: 12",
        "            source: { ref: execucoes }",
        "            config: { title: 'Executores ativos', columns: [projeto, marco, tarefa, papel, executor, equipamento, minutos] }",
        "      - title: Alertas",
        "        columns: 12",
        "        widgets:",
        "          - widget: table",
        "            colSpan: 12",
        "            source: { ref: alertas }",
        "            config: { title: 'Alertas', columns: [projeto, tipo, detalhe] }",
    ]
    for view in panel_views():
        lines.extend([
            "      - title: %s" % manifest_quote(view.title),
            "        columns: 12",
            "        widgets:",
            "          - widget: progress-bar",
            "            colSpan: 12",
            "            source: { ref: marcos, filter: { projeto: %s } }"
            % manifest_quote(view.id),
            "            config: { title: 'Marcos', labelField: titulo, valueField: feito, maxField: total, valueTextField: resumo, captionField: legenda, unit: %s, footer: false }"
            % manifest_quote(view.unit),
        ])
    return "\n".join(lines) + "\n"


def panel_path():
    directories = []
    for executable in (sys.executable, shutil.which("node"), shutil.which("git")):
        if executable:
            directory = str(Path(executable).absolute().parent)
            if directory not in directories:
                directories.append(directory)
    for directory in ("/usr/bin", "/bin"):
        if directory not in directories:
            directories.append(directory)
    return ":".join(directories)


def render_plist(label, program_arguments, progress_dir, logs_dir):
    environment = {"PATH": panel_path()}
    if os.environ.get("ATOMIC_SKILLS_HOME"):
        environment["ATOMIC_SKILLS_HOME"] = os.environ["ATOMIC_SKILLS_HOME"]
    value = {
        "Label": label,
        "ProgramArguments": program_arguments,
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 30,
        "WorkingDirectory": str(progress_dir),
        "StandardOutPath": str(Path(logs_dir) / ("%s.log" % label)),
        "StandardErrorPath": str(Path(logs_dir) / ("%s.log" % label)),
        "EnvironmentVariables": environment,
    }
    return plistlib.dumps(value, fmt=plistlib.FMT_XML, sort_keys=True)


def panel_watch_arguments(python):
    arguments = [
        python,
        str(PROGRESS_SCRIPT),
        "watch",
        "--out",
        str(panel_data_dir()),
        "--interval",
        str(PANEL_WATCH_INTERVAL),
        "--fetch-every",
        "120",
    ]
    delegate = find_delegate()
    if delegate:
        delegate = str(Path(delegate).expanduser().absolute())
        if Path(delegate).is_file():
            arguments.extend(["--delegate", delegate])
    return arguments


def panel_client_dir(aideck):
    return Path(aideck).parent / "client"


def panel_service_arguments(aideck, port):
    node = shutil.which("node")
    return [
        node,
        str(aideck),
        "serve",
        "--port=%d" % port,
        "--static-dir=%s" % panel_client_dir(aideck),
    ]


def panel_desired_files(aideck, port, python):
    manifest = panel_manifest_path()
    watch_plist = panel_plist_path(PANEL_WATCH_LABEL)
    service_plist = panel_plist_path(PANEL_SERVICE_LABEL)
    desired = {
        str(manifest): render_manifest().encode("utf-8"),
        str(watch_plist): render_plist(
            PANEL_WATCH_LABEL,
            panel_watch_arguments(python),
            panel_progress_dir(),
            panel_logs_dir(),
        ),
        str(service_plist): render_plist(
            PANEL_SERVICE_LABEL,
            panel_service_arguments(aideck, port),
            panel_progress_dir(),
            panel_logs_dir(),
        ),
    }
    return desired, [watch_plist, service_plist]


def panel_refusal(existing, state):
    """Return a message when an existing file is not ours, else None."""
    recorded = {}
    if isinstance(state, dict) and isinstance(state.get("files"), dict):
        recorded = state["files"]
    for path in existing:
        item = Path(path)
        if item.is_symlink():
            return "%s is a symlink; refusing to replace it" % item
        if not os.path.lexists(item):
            continue
        try:
            current = sha256_file(item)
        except OSError as exc:
            return "%s exists and cannot be hashed: %s" % (item, exc)
        if recorded.get(str(path)) != current:
            return (
                "%s already exists and the panel state does not record it "
                "with the same content" % item
            )
    return None


def refresh_manifest():
    """Regenerate the panel manifest after `add`/`remove`, when still ours."""
    try:
        state = load_panel_state()
        if state is not None:
            validate_panel_state(state)
    except PanelError as exc:
        print("progress: %s" % exc, file=sys.stderr)
        return
    if state is None:
        return
    path = panel_manifest_path()
    recorded = (state.get("files") or {}).get(str(path))
    try:
        if not path.is_file():
            return
        current = sha256_file(path)
    except OSError:
        return
    if recorded != current:
        print(
            "progress: %s foi editado; o manifesto não será regenerado" % path,
            file=sys.stderr,
        )
        return
    try:
        data = render_manifest().encode("utf-8")
        new_hash = sha256_bytes(data)
        if new_hash != current:
            write_atomic(path, data)
        files = dict(state.get("files") or {})
        files[str(path)] = new_hash
        state["files"] = files
        save_panel_state(state)
    except (OSError, PanelError, ValueError) as exc:
        print("progress: cannot regenerate the panel manifest: %s" % exc, file=sys.stderr)
