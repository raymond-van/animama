"""Write or verify the authoring extension's carried copy of the connector's instructions and tool list.

The desktop extension (``src/frontend/web/connector-extension``) passes a Claude
conversation's calls to the connector. While Animama is closed it answers the
handshake and the tool list by itself, from a copy it carries. This writes that
copy from the connector's own definitions, so the two cannot drift:

    uv run --no-sync python src/backend/packaging/connector_extension.py
    uv run --no-sync python src/backend/packaging/connector_extension.py --check
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from animama.app.generation.connector import INSTRUCTIONS, TOOLS

CARRIED_TOOLS = "src/frontend/web/connector-extension/tools.json"
"""The carried copy, relative to the repository root. The web build packs it into the extension."""


def carried_tools() -> str:
    """The carried copy's text: the instructions and the tools exactly as the connector answers them.

    Keys keep the connector's own order, which is the order a client's model
    reads a tool's properties in.
    """

    return json.dumps({"instructions": INSTRUCTIONS, "tools": list(TOOLS)}, indent=2, ensure_ascii=False) + "\n"


def sync_carried_tools(root: Path, *, check: bool = False) -> None:
    """Write the carried copy under ``root``, or with ``check`` require that it is already current."""

    destination = root / CARRIED_TOOLS
    payload = carried_tools().encode("utf-8")
    if not check:
        destination.write_bytes(payload)
    elif not destination.is_file() or destination.read_bytes() != payload:
        raise ValueError(
            f"{CARRIED_TOOLS} differs from the connector's tool list; run "
            "uv run --no-sync python src/backend/packaging/connector_extension.py"
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify the carried copy instead of writing it")
    arguments = parser.parse_args()
    try:
        sync_carried_tools(Path(__file__).resolve().parents[3], check=arguments.check)
    except ValueError as error:
        raise SystemExit(str(error)) from error
