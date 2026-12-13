"""The authoring extension's carried copies stay the connector's own (spec #942, decision D29).

The desktop extension (``src/frontend/web/connector-extension``) answers the
handshake and the tool list by itself while Animama is closed. Everything it
says then is a copy of what the connector says: the generated ``tools.json``,
the tool names in its manifest, and a few protocol values in its program.
These tests fail when a copy drifts.
"""

from __future__ import annotations

import json
import runpy
from pathlib import Path

import pytest

from animama.app.generation import connector, connector_protocol
from animama.local.http.config import CONNECTOR_BODY_LIMIT

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "src/frontend/web/connector-extension"
GENERATOR = runpy.run_path(str(ROOT / "src/backend/packaging/connector_extension.py"))


def test_carried_tool_list_is_what_the_connector_answers() -> None:
    carried = json.loads((EXTENSION / "tools.json").read_text(encoding="utf-8"))

    assert carried == {"instructions": connector.INSTRUCTIONS, "tools": list(connector.TOOLS)}
    assert [tool["name"] for tool in carried["tools"]] == list(connector.TOOL_NAMES)
    # Byte for byte, with the connector's key order: the generator's check passes on the tracked file.
    assert (EXTENSION / "tools.json").read_bytes() == GENERATOR["carried_tools"]().encode("utf-8")
    GENERATOR["sync_carried_tools"](ROOT, check=True)


def test_generator_writes_the_copy_and_its_check_refuses_a_stale_one(tmp_path: Path) -> None:
    destination = tmp_path / GENERATOR["CARRIED_TOOLS"]
    destination.parent.mkdir(parents=True)

    with pytest.raises(ValueError, match="connector_extension.py"):
        GENERATOR["sync_carried_tools"](tmp_path, check=True)
    GENERATOR["sync_carried_tools"](tmp_path)
    GENERATOR["sync_carried_tools"](tmp_path, check=True)
    assert destination.read_bytes() == (EXTENSION / "tools.json").read_bytes()
    assert destination.read_bytes().endswith(b"}\n")

    destination.write_text(destination.read_text(encoding="utf-8").replace("create_draft", "make_draft"), "utf-8")
    with pytest.raises(ValueError, match="differs from the connector's tool list"):
        GENERATOR["sync_carried_tools"](tmp_path, check=True)


def test_manifest_names_the_connectors_tools() -> None:
    manifest = json.loads((EXTENSION / "manifest.template.json").read_text(encoding="utf-8"))

    assert tuple(tool["name"] for tool in manifest["tools"]) == connector.TOOL_NAMES
    assert all(tool["description"].strip() for tool in manifest["tools"])


def test_program_carries_the_connectors_protocol_values() -> None:
    """The program answers the handshake in the connector's words; each value is one line of its source."""

    program = (EXTENSION / "bridge.cjs").read_text(encoding="utf-8")

    for name, value in (
        ("SERVER_NAME", connector_protocol.SERVER_NAME),
        ("SERVER_TITLE", connector_protocol.SERVER_TITLE),
        ("STATELESS_VERSION", connector_protocol.STATELESS_VERSION),
        ("HANDSHAKE_VERSIONS", list(connector_protocol.HANDSHAKE_VERSIONS)),
        ("TOOL_LIST_TTL_MS", connector_protocol.TOOL_LIST_TTL_MS),
        ("REQUEST_MAX_BYTES", CONNECTOR_BODY_LIMIT),
    ):
        assert f"const {name} = {json.dumps(value)};\n" in program, name
