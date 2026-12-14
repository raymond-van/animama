# 0044: A paired token admits an outside authoring client on the connector's own path

- Status: proposed (for owner acceptance with the pull request)
- Recorded: 2026-12-13
- Retrospective: no
- Original decision date: 2026-12-13 (owner approval of the connector's
  design at gate G6 of the
  [execution plan](../plans/in-app-generation/in-app-generation-execplan.md),
  for [issue #942](https://github.com/raymond-van/animama/issues/942))
- Decision basis: Decisions D21 to D32 of the plan's Phase 8, approved by the
  owner as proposed, and requirements R9.1 to R9.3 of the agreed
  [specification snapshot](../plans/in-app-generation/in-app-generation-spec.md).
  The owner has not yet accepted this record.

## Context

A person with a Claude subscription cannot use it inside Animama: Anthropic's
terms do not let another application offer a Claude sign-in or send requests
through a person's plan. They may use their own Claude client. So the content
assistant's authoring tools are offered to such a client, and to any other
agent client that takes a local Model Context Protocol (MCP) server.

[ADR 0002](0002-accountless-installation-and-http-admission.md) admits only
the application's own page. On the desktop app every product request needs
the launch's renderer cookie, so no outside process is admitted at all. On a
self-hosted stack a local program is admitted only by presenting a page's
headers. Neither is a way in for a client that a model drives.

What the clients can do settles the shape. Claude Code calls an HTTP server
by address and sends a fixed header. A conversation in the Claude desktop app
runs only local stdio programs, installed as a desktop extension. A connector
added on the claude.ai side is called from Anthropic's servers and cannot
reach a loopback address. Any page a person visits can send a request to a
port on their computer, so an open loopback path is not an option.

## Decision

1. **One path, in the backend.** `POST /connector/mcp` on FastAPI, mounted
   only by the local composition and present only where `content_generation`
   is. One JSON-RPC message comes in and one JSON object goes out: no stream,
   no session and no `GET`. It answers the handshake clients send today and
   the stateless form of MCP revision 2026-07-28, then the tool list and tool
   calls, and nothing else of the protocol.
2. **A third kind of admitted request.** Beside the page's requests and the
   desktop's private controls, a request to the connector's path is admitted
   by this rule alone, and no other request is judged by it:
   - the installation's origin is loopback `http`;
   - it is an HTTP `POST` to exactly that path, with `Host` exactly
     `127.0.0.1:<port>`;
   - it carries no `Origin`, `Sec-Fetch-Site` or `Sec-Fetch-Dest` header,
     which a browser attaches and cannot leave out;
   - it carries one `Authorization: Bearer <token>` whose hash is a paired
     connection's;
   - its body is at most 4 MiB.

   The renderer cookie is neither needed nor accepted on this path, and the
   token is neither needed nor accepted anywhere else. Every other path keeps
   its rules.
3. **Pairing is the person's action.** A connection is made on the Generate
   page, through ordinary page routes. Its token is 32 random bytes, returned
   once and never stored: storage holds the SHA-256 hash, the name and the
   times of creation and last use. Revoking deletes the row.
4. **Loopback installations only.** The connector's address is always
   `http://127.0.0.1:<port>`. An installation behind an operator's own TLS and
   authentication boundary has no connector.
5. **Authoring tools only.** A paired client can read Animama's packaged
   authoring guidance and the Included examples it names, write and revise
   drafts, read and list the drafts it wrote, and ask for the page's checks
   and review frames. No tool saves, deletes or restores, takes a path, a URL
   or a command, or starts a model request. Saving stays the person's action
   in the app.
6. **A connection reaches only what it wrote.** Its drafts live in
   conversations of their own, which take no in-app run. A tool returns
   Animama's shipped text, the connection's own drafts, and reports and
   frames the app made of them. It returns nothing from the person's Library
   and nothing of their own Avatar: review frames are drawn on the Included
   Avatars, and a check report and a draft's status leave out the comparison
   with the chosen Avatar's expression names.
7. **The open Generate page does the checks and frames.** It holds a long
   poll, through which the backend hands it connector drafts to check and
   frames to draw. With no page open the tools say so at once.
8. **Two set-ups.** A client that takes an HTTP server is given the address
   and the header. The Claude desktop app's conversations get a desktop
   extension: a small program with no secret inside, which passes the
   conversation's calls to the path and is given the address and token as one
   connection code.

## Reason and consequences

The token keeps out a caller the person did not pair. Refusing every `Origin`
keeps out pages even if a token leaked, since a browser names the page on
such a request and no page is a connector's caller. `Sec-Fetch-Mode` is not
refused: Node's own `fetch` sends it on every request, and a client built on
Node is a caller. The private desktop controls draw the same line. The exact `Host` keeps
out a page that points a name of its own at `127.0.0.1`. Keeping only the
hash means a copy of the database opens nothing.

The rule is separate from the page's, not an addition to it, because on a
self-hosted stack a request with no `Origin` to a path outside `/v1` passes
the page's rule as it stands.

Limiting a connection to its own drafts and to Animama's shipped text is
about the client as much as about Animama. A coding agent may be able to run
commands, so text from an imported package or an Avatar file must not reach
it through a tool result.

Consequences to accept:

- The token is readable where the client keeps it. Claude Code stores the
  header as written in the person's own configuration file; the desktop
  extension's code is kept in the operating system's secure storage. A
  program that can read that file can author drafts as the connection, until
  the person revokes it.
- A client that connects by address sends its token to whatever listens on
  the port. A program that takes the port while Animama is closed receives it
  with the client's next call.
- On a self-hosted stack a local program can already act as the owner by
  sending a page's headers (ADR 0002). The token keeps no such program out
  there; it gives an agent client a narrower way in than that.
- Nothing is checked until the Generate page is open, and the backend runs
  only while the app does.
- What a client's model is sent goes to that client's provider under the
  person's own agreement with it: the guidance, the examples, the
  connection's drafts and reports, and frames of the Included Avatars.
- A client keys the faces every Avatar plays, not one Avatar's own shapes:
  the chosen Avatar's expression names are not offered to it.
- A client learns one thing of the person's Library: whether a Selector ID it
  proposes for a draft is already taken. A draft is validated as the
  assistant's own are, so that it can be saved as it stands.

## Alternatives considered

- **MCP's OAuth sign-in.** It suits a server with accounts. An installation
  has none, and a sign-in page on loopback would be one more thing to guard.
- **A bridge program alone**, started by each client over standard input and
  output. Claude Code and other clients would then need an installed
  program for what an address and a header already do.
- **An open loopback path.** Any page and any program could author drafts.
- **Admitting an outside client by the page's rule** on a self-hosted stack.
  It would give a model-driven client every route, and the desktop app would
  still have no way in.
- **The `mcp` SDK** in place of a hand-written route. It follows protocol
  revisions for its users, and brings a mounted application with sessions
  and streams of its own. One bounded route is easier to hold to the
  admission rule and the route inventory.
- **A connector added on the claude.ai side.** It is called from Anthropic's
  servers and cannot reach a loopback address without a public tunnel.

## Evidence

The rule is `LocalHTTPAdmission._connector` in
[HTTP admission](../../src/backend/animama/local/http/admission.py), with its
negative tests in `tests/test_local_http_connector.py`. Pairing and what a
connection may reach are
[connections.py](../../src/backend/animama/app/generation/connections.py);
the tools and the protocol are `connector.py` and `connector_protocol.py`
beside it, composed in
[generation_connector.py](../../src/backend/animama/server/generation_connector.py).
`tests/test_generation_connector_api.py` drives a paired client and the page
through the real boundary.
[Content generation](../frontend/features/content-generation.md#authoring-from-your-own-agent-client)
and the [local HTTP boundary](../frontend/architecture/auth-server.md)
describe current behavior. The plan's Phase 8 records what was read of the
clients' documentation and what was not run in a real client.
