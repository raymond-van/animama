"""The part of the Model Context Protocol (MCP) the connector speaks: one JSON-RPC message in, one answer out.

A paired client posts each message to the connector's one path and reads one
JSON object back (spec #942, decision D21). There is no stream, no session
and no ``GET``. Two forms of the protocol are answered from the one path,
because clients in use send both:

- The handshake form (revisions 2025-03-26 to 2025-11-25): ``initialize``,
  its ``notifications/initialized``, ``ping``, then ``tools/list`` and
  ``tools/call``.
- The stateless form (revision 2026-07-28): every request names its protocol
  version in ``params._meta`` and in the ``MCP-Protocol-Version`` header;
  ``server/discover`` replaces the handshake, and every result carries
  ``resultType``.

Nothing else of the protocol exists here: no resources, prompts, sampling,
elicitation or tasks. A method that is not answered is refused by name.

This module knows nothing of HTTP beyond the status an answer should travel
with, and nothing of what a tool does: its caller supplies ``call_tool``.
"""

from __future__ import annotations

import base64
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, Final

from .clip_edits import JsonObject
from .connector import INSTRUCTIONS, TOOL_NAMES, TOOLS, ToolResult

SERVER_NAME: Final = "animama"
SERVER_TITLE: Final = "Animama authoring"
STATELESS_VERSION: Final = "2026-07-28"
HANDSHAKE_VERSIONS: Final = ("2025-11-25", "2025-06-18", "2025-03-26")
"""The handshake revisions answered, the newest first; ``initialize`` settles on one of them."""
SUPPORTED_VERSIONS: Final = (STATELESS_VERSION, *HANDSHAKE_VERSIONS)

_VERSION_KEY: Final = "io.modelcontextprotocol/protocolVersion"
_SERVER_INFO_KEY: Final = "io.modelcontextprotocol/serverInfo"
TOOL_LIST_TTL_MS: Final = 300_000
"""How long a client may keep the tool list: it changes only with the app's version."""

PARSE_ERROR: Final = -32700
INVALID_REQUEST: Final = -32600
METHOD_NOT_FOUND: Final = -32601
INVALID_PARAMS: Final = -32602
HEADER_MISMATCH: Final = -32020
UNSUPPORTED_VERSION: Final = -32022

CallTool = Callable[[str, Mapping[str, Any]], Awaitable[ToolResult]]
"""Runs one tool of ``TOOL_NAMES`` for the caller's connection."""


@dataclass(frozen=True)
class Answer:
    """What goes back for one message: the HTTP status, and the JSON body, or ``None`` for an empty 202."""

    status: int
    body: JsonObject | None = None


def _error(message_id: object, code: int, text: str, *, status: int, data: JsonObject | None = None) -> Answer:
    error: JsonObject = {"code": code, "message": text}
    if data is not None:
        error["data"] = data
    return Answer(status, {"jsonrpc": "2.0", "id": message_id, "error": error})


def parse_error() -> Answer:
    """The answer to a body that is not JSON."""

    return _error(None, PARSE_ERROR, "Parse error", status=400)


def _echoed_id(message: Mapping[str, Any]) -> str | int | None:
    """The message's id when an answer may carry it: a whole number, or a string that can be written as UTF-8.

    Anything else is not echoed. JSON can spell half of a surrogate pair,
    which Python reads as text and no response can encode.
    """

    message_id = message.get("id")
    if isinstance(message_id, bool) or not isinstance(message_id, str | int):
        return None
    if isinstance(message_id, str):
        try:
            message_id.encode("utf-8")
        except UnicodeEncodeError:
            return None
    return message_id


def _server_info(version: str) -> JsonObject:
    return {"name": SERVER_NAME, "title": SERVER_TITLE, "version": version}


def _tool_content(result: ToolResult) -> JsonObject:
    content: list[JsonObject] = [{"type": "text", "text": result.text}]
    content += [
        {"type": "image", "data": base64.b64encode(sheet.content).decode("ascii"), "mimeType": sheet.media_type}
        for sheet in result.images
    ]
    return {"content": content, "isError": result.is_error}


async def answer(message: object, *, headers: Mapping[str, str], server_version: str, call_tool: CallTool) -> Answer:
    """Answer one posted message. ``headers`` are the request's, with lower-case names.

    A message that is not one JSON-RPC request or notification is refused
    with 400; a batch is not accepted (the protocol dropped batches in
    2025-06-18). A notification, and a response a client posts, are taken
    with an empty 202. ``call_tool`` is awaited only for a ``tools/call``
    that names a real tool with an object of arguments.
    """

    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return _error(None, INVALID_REQUEST, "Invalid request", status=400)
    method = message.get("method")
    if method is None and ("result" in message or "error" in message):
        return Answer(202)
    if not isinstance(method, str):
        return _error(_echoed_id(message), INVALID_REQUEST, "Invalid request", status=400)
    params = message.get("params", {})
    if not isinstance(params, dict):
        return _error(_echoed_id(message), INVALID_PARAMS, "Invalid params", status=400)
    if "id" not in message:
        # A notification, such as the handshake's ``notifications/initialized``: nothing is answered.
        return Answer(202)
    message_id = _echoed_id(message)
    if message_id is None:
        return _error(None, INVALID_REQUEST, "Invalid request", status=400)

    meta = params.get("_meta")
    declared = meta.get(_VERSION_KEY) if isinstance(meta, dict) else None
    header_version = headers.get("mcp-protocol-version")
    stateless = declared is not None or header_version == STATELESS_VERSION or method == "server/discover"
    if stateless:
        return await _stateless(message_id, method, params, declared, headers, server_version, call_tool)
    if header_version is not None and header_version not in HANDSHAKE_VERSIONS:
        return _error(
            message_id,
            INVALID_REQUEST,
            "Unsupported protocol version",
            status=400,
            data={"supported": list(SUPPORTED_VERSIONS), "requested": header_version[:32]},
        )
    return await _handshake(message_id, method, params, server_version, call_tool)


async def _handshake(
    message_id: str | int, method: str, params: JsonObject, server_version: str, call_tool: CallTool
) -> Answer:
    def result(value: JsonObject) -> Answer:
        return Answer(200, {"jsonrpc": "2.0", "id": message_id, "result": value})

    if method == "initialize":
        requested = params.get("protocolVersion")
        return result(
            {
                # The client's own revision when it is one of ours, else our newest: the client then decides.
                "protocolVersion": requested if requested in HANDSHAKE_VERSIONS else HANDSHAKE_VERSIONS[0],
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": _server_info(server_version),
                "instructions": INSTRUCTIONS,
            }
        )
    if method == "ping":
        return result({})
    if method == "tools/list":
        return result({"tools": list(TOOLS)})
    if method == "tools/call":
        called = await _call(message_id, params, call_tool, status=200)
        return called if isinstance(called, Answer) else result(called)
    return _error(message_id, METHOD_NOT_FOUND, "Method not found", status=200)


async def _stateless(
    message_id: str | int,
    method: str,
    params: JsonObject,
    declared: object,
    headers: Mapping[str, str],
    server_version: str,
    call_tool: CallTool,
) -> Answer:
    header_version = headers.get("mcp-protocol-version")
    version = declared if declared is not None else header_version
    if declared is not None and header_version is not None and declared != header_version:
        return _error(message_id, HEADER_MISMATCH, "Header mismatch", status=400)
    if version != STATELESS_VERSION:
        return _error(
            message_id,
            UNSUPPORTED_VERSION,
            "Unsupported protocol version",
            status=400,
            data={"supported": list(SUPPORTED_VERSIONS), "requested": str(version)[:32]},
        )
    # The headers mirror the body so an intermediary can route without parsing it; one that disagrees is refused.
    named = params.get("name")
    for header, value in (("mcp-method", method), ("mcp-name", named if method == "tools/call" else None)):
        mirrored = headers.get(header)
        if mirrored is not None and value is not None and mirrored != value:
            return _error(message_id, HEADER_MISMATCH, "Header mismatch", status=400)

    def result(value: JsonObject) -> Answer:
        return Answer(200, {"jsonrpc": "2.0", "id": message_id, "result": {"resultType": "complete", **value}})

    if method == "server/discover":
        return result(
            {
                "supportedVersions": list(SUPPORTED_VERSIONS),
                "capabilities": {"tools": {}},
                "_meta": {_SERVER_INFO_KEY: _server_info(server_version)},
                "instructions": INSTRUCTIONS,
                "ttlMs": TOOL_LIST_TTL_MS,
                "cacheScope": "private",
            }
        )
    if method == "tools/list":
        return result({"tools": list(TOOLS), "ttlMs": TOOL_LIST_TTL_MS, "cacheScope": "private"})
    if method == "tools/call":
        called = await _call(message_id, params, call_tool, status=400)
        return called if isinstance(called, Answer) else result(called)
    return _error(message_id, METHOD_NOT_FOUND, "Method not found", status=404)


async def _call(message_id: str | int, params: JsonObject, call_tool: CallTool, *, status: int) -> Answer | JsonObject:
    """Run a ``tools/call`` and return its result, or the answer to a call that names no tool of ours."""

    name = params.get("name")
    if not isinstance(name, str) or name not in TOOL_NAMES:
        # The name is the caller's text: quoted in part, and never looked up anywhere.
        shown = name[:64] if isinstance(name, str) else ""
        return _error(message_id, INVALID_PARAMS, f"Unknown tool: {shown}", status=status)
    arguments = params.get("arguments", {})
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        return _error(message_id, INVALID_PARAMS, "Tool arguments must be an object", status=status)
    return _tool_content(await call_tool(name, arguments))


__all__ = [
    "HANDSHAKE_VERSIONS",
    "SERVER_NAME",
    "STATELESS_VERSION",
    "SUPPORTED_VERSIONS",
    "Answer",
    "CallTool",
    "answer",
    "parse_error",
]
