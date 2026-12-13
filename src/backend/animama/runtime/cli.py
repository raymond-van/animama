"""Stable CLI for the frozen local backend. Credentials travel only via env."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from collections.abc import Sequence
from pathlib import Path


def parser() -> argparse.ArgumentParser:
    command = argparse.ArgumentParser(prog="animama-runtime", description=__doc__)
    command.add_argument("--version", action="version", version="animama-runtime 0.1.0")
    commands = command.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve", help="Serve the installation's loopback application")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, required=True)
    database = commands.add_parser("database").add_subparsers(dest="operation", required=True)
    database.add_parser("bootstrap", help="Apply packaged schema and installation resources")
    database.add_parser("inspect", help="Report owned database versions and installation principal")
    database.add_parser("provision", help="Create the fixed private desktop database after initdb")
    content = commands.add_parser("content").add_subparsers(dest="operation", required=True)
    content.add_parser("rescan", help="Reconcile content for the generated installation owner")
    content.add_parser("audit", help="Audit the starter closure at ANIMAMA_DESKTOP_INCLUDED_ROOT")
    worker = commands.add_parser("worker").add_subparsers(dest="operation", required=True)
    worker.add_parser("avatar-cleanup")
    setup = commands.add_parser(
        "audiocpp-setup",
        help="Make an audio.cpp config and install Pocket voices in the owner's models folder (desktop Start server)",
    ).add_subparsers(dest="operation", required=True)
    for name in ("scan", "write", "voices"):
        operation = setup.add_parser(name)
        operation.add_argument("--models-dir", type=Path, required=True)
        if name == "write":
            from animama.runtime.audiocpp_setup import BACKENDS

            operation.add_argument("--backend", choices=BACKENDS, required=True)
        else:
            operation.add_argument("--runtime-root", type=Path, required=True)
            operation.add_argument("--data-dir", type=Path)
        if name != "scan":
            operation.add_argument("--replace", action="store_true")
    commands.add_parser("audit-resources", help="Verify frozen resources without credentials or a database")
    commands.add_parser(
        "parse-upload",
        help="Read one uploaded file from standard input within limits (started by the server)",
    )
    return command


async def _rescan() -> None:
    from animama.local.database import LocalDatabase
    from animama.local.installation_principal import InstallationPrincipalService
    from animama.local.installation_repository import (
        SQLAlchemyInstallationSettingsRepository,
    )
    from animama.server.config import Settings
    from animama.server.content_startup import rescan_content_once
    from animama.server.local_runtime import initialize_local_runtime

    runtime_settings = Settings()
    paths = initialize_local_runtime(runtime_settings)
    database = LocalDatabase(runtime_settings)
    try:
        factory = database.session_factory()
        async with factory() as session:
            principal = await InstallationPrincipalService(
                SQLAlchemyInstallationSettingsRepository(session)
            ).require_principal()
        await rescan_content_once(paths, owner_id=principal, session_factory=factory)
    finally:
        await database.close()


def _audiocpp_setup(args: argparse.Namespace) -> int:
    """Run one ``audiocpp-setup`` operation and print its JSON report (spec #962 D22, D23).

    The desktop main process passes the models folder the owner chose for Start server. A failure the
    owner can act on is a JSON ``error`` code; anything else prints only a code,
    because messages can hold host paths and the supervisor logs this stderr.
    """

    from animama.runtime import audiocpp_setup as setup

    try:
        if args.operation == "write":
            report = setup.write_report(args.models_dir, backend=args.backend, replace=args.replace)
        else:
            sources = setup.VoiceSources(args.runtime_root, args.data_dir)
            report = (
                setup.scan_report(args.models_dir, sources)
                if args.operation == "scan"
                else setup.voices_report(args.models_dir, sources, replace=args.replace)
            )
    except setup.SetupError as exc:
        report = {"schema_version": setup.SCHEMA_VERSION, "error": exc.code}
    except Exception:
        print("audiocpp_setup_failed", file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    args = parser().parse_args(argv)
    if args.command == "serve":
        # Load keys into the runtime store and drop them from the environment
        # before any provider SDK is imported: the ElevenLabs client captures
        # ELEVENLABS_API_KEY as a default argument at import.
        from animama.server.runtime_credentials import scrub_credential_environment

        scrub_credential_environment()
        from animama.server.local_runtime import is_loopback_host

        if not is_loopback_host(args.host) or not 1 <= args.port <= 65535:
            parser().error("serve requires a loopback host and a port from 1 to 65535")
        os.environ["ANIMAMA_LOCAL_BIND_HOST"] = args.host
        from urllib.parse import urlsplit

        from animama.local.http.server import serve
        from animama.server.app import create_local_app
        from animama.server.config import Settings
        from animama.server.local_http import local_http_config

        runtime_settings = Settings()
        http = local_http_config(runtime_settings)
        origin = urlsplit(http.public_origin)
        if (
            http.desktop is None
            or runtime_settings.animama_web_root is None
            or origin.scheme != "http"
            or origin.hostname != args.host
            or (origin.port or 80) != args.port
            or not os.environ.get("ANIMAMA_PROCESS_START_TOKEN")
        ):
            parser().error("serve requires the owned desktop origin, built assets and paired launch credentials")
        serve(
            create_local_app(runtime_settings=runtime_settings),
            host=args.host,
            port=args.port,
            reload=False,
        )
    elif args.command == "database":
        from animama.server.db_bootstrap import bootstrap_database, inspect_database, provision_desktop_database

        if args.operation == "provision":
            provision_desktop_database()
            print(json.dumps({"schema_version": 1, "database_provisioned": True}))
        else:
            result = bootstrap_database() if args.operation == "bootstrap" else inspect_database()
            print(json.dumps(result, sort_keys=True))
    elif args.command == "content" and args.operation == "rescan":
        asyncio.run(_rescan())
    elif args.command == "content":
        from animama.runtime.starter_content import starter_inventory

        root = os.environ.get("ANIMAMA_DESKTOP_INCLUDED_ROOT")
        if not root:
            parser().error("content audit requires ANIMAMA_DESKTOP_INCLUDED_ROOT")
        print(json.dumps(starter_inventory(Path(root)), indent=2, sort_keys=True))
    elif args.command == "worker":
        from animama.workers.avatar_upload_cleanup import main as cleanup

        asyncio.run(cleanup())
    elif args.command == "audiocpp-setup":
        return _audiocpp_setup(args)
    elif args.command == "parse-upload":
        # Parser code is imported only inside the child, after it installs its guards.
        from animama.adapters.parsers.parse_child import run_parse_child

        return run_parse_child()
    else:
        from animama.runtime.resources import print_resource_audit

        print_resource_audit()
    return 0


if __name__ == "__main__":
    sys.exit(main())
