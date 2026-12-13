import { CopyIcon, DownloadIcon } from "lucide-react";
import { useId, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { messageTimestampMs } from "@animama/product-ui/chat";
import { useFormatters } from "@animama/product-ui/i18n";
import type {
  PyGenerationConnection,
  PyGenerationConnectionCreated,
} from "@animama/runtime-contracts/api-types";

import { copyText } from "@/lib/diagnostics/copy-text";
import { readApiError } from "@/lib/errors/apiError";
import { useGenerationConnections } from "@/query/hooks/useGenerationConnections";
import {
  useCreateGenerationConnection,
  useRevokeGenerationConnection,
} from "@/query/mutations/useGenerationConnectionMutations";
import { Button } from "@/ui/components/button";
import { ConfirmDeleteDialog } from "@/ui/components/confirm-delete-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/ui/components/dialog";
import { Input } from "@/ui/components/input";
import { Label } from "@/ui/components/label";
import {
  claudeCodeCommand,
  connectionCode,
  connectionHeader,
  downloadConnectorExtension,
} from "./connectionSetup";

/** The longest name the backend takes for a connection. */
const MAX_CONNECTION_NAME_LENGTH = 60;
/**
 * The name offered for a new connection: the client most people pair first.
 * It is a product's name, so it reads the same in every UI Locale.
 */
const SUGGESTED_CONNECTION_NAME = "Claude Code";

/** A refused pairing in words, from the backend's code. */
function addFailureText(
  t: TFunction<"generate">,
  code: string | null,
  limit: number,
): string {
  switch (code) {
    case "generation_connection_limit":
      return t("connections.add.limit", { limit });
    case "generation_connection_name_invalid":
      return t("connections.add.nameInvalid", {
        max: MAX_CONNECTION_NAME_LENGTH,
      });
    case "generation_connector_unavailable":
      return t("connections.unavailable");
    default:
      return t("connections.add.failed");
  }
}

/**
 * One value to hand to a client, with a button that copies it. The value is
 * shown as it is copied; nothing about it is logged or put in a notice.
 */
function CopyableValue({
  label,
  value,
  copyLabel,
  testId,
}: {
  /** What the value is, where the text around it does not already say. */
  label?: string;
  value: string;
  /** The copy button's accessible name, which says what it copies. */
  copyLabel: string;
  testId: string;
}) {
  const { t } = useTranslation("generate");
  const copy = async () => {
    if (await copyText(value)) toast.success(t("connections.copy.done"));
    else toast.error(t("connections.copy.failed"));
  };
  return (
    <div className="space-y-1">
      {label ? <p className="text-muted-foreground text-xs">{label}</p> : null}
      <div className="flex items-start gap-2">
        <code
          data-testid={testId}
          className="bg-muted min-w-0 flex-1 rounded-md px-2 py-1.5 font-mono text-xs break-all select-all"
        >
          {value}
        </code>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={copyLabel}
          data-testid={`${testId}-copy`}
          onClick={() => void copy()}
        >
          <CopyIcon aria-hidden="true" />
          {t("connections.copy.action")}
        </Button>
      </div>
    </div>
  );
}

/**
 * What a connection that was just added shows once: its token, as the
 * command, the connection code and the header a client takes, each with a
 * copy button, and what to keep in mind while the client works.
 */
function ConnectionCreatedPanel({
  created,
  onDone,
}: {
  created: PyGenerationConnectionCreated;
  /** Leave the one-time values for the list; they cannot be shown again. */
  onDone: () => void;
}) {
  const { t } = useTranslation("generate");
  const titleId = useId();
  const { address, token, connection } = created;
  return (
    <section
      aria-labelledby={titleId}
      className="space-y-4"
      data-testid="generate-connection-created"
    >
      <div className="space-y-1">
        <h3 id={titleId} className="text-sm font-semibold">
          {t("connections.created.title", { name: connection.name })}
        </h3>
        <p className="text-sm font-medium" role="note">
          {t("connections.created.once")}
        </p>
      </div>

      <div className="border-border/60 space-y-2 rounded-xl border p-3">
        <h4 className="text-sm font-semibold">
          {t("connections.created.claudeCode.title")}
        </h4>
        <p className="text-muted-foreground text-xs">
          {t("connections.created.claudeCode.steps")}
        </p>
        <CopyableValue
          value={claudeCodeCommand(address, token)}
          copyLabel={t("connections.created.claudeCode.copy")}
          testId="generate-connection-command"
        />
      </div>

      <div className="border-border/60 space-y-2 rounded-xl border p-3">
        <h4 className="text-sm font-semibold">
          {t("connections.created.desktop.title")}
        </h4>
        <ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-xs">
          <li>{t("connections.created.desktop.install")}</li>
          <li>{t("connections.created.desktop.paste")}</li>
          <li>{t("connections.created.desktop.allow")}</li>
        </ol>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="generate-connection-extension"
          onClick={downloadConnectorExtension}
        >
          <DownloadIcon aria-hidden="true" />
          {t("connections.created.desktop.download")}
        </Button>
        <CopyableValue
          label={t("connections.created.desktop.codeLabel")}
          value={connectionCode(address, token)}
          copyLabel={t("connections.created.desktop.copy")}
          testId="generate-connection-code"
        />
      </div>

      <div className="border-border/60 space-y-2 rounded-xl border p-3">
        <h4 className="text-sm font-semibold">
          {t("connections.created.other.title")}
        </h4>
        <p className="text-muted-foreground text-xs">
          {t("connections.created.other.intro")}
        </p>
        <CopyableValue
          label={t("connections.created.other.addressLabel")}
          value={address}
          copyLabel={t("connections.created.other.copyAddress")}
          testId="generate-connection-address"
        />
        <CopyableValue
          label={t("connections.created.other.headerLabel")}
          value={connectionHeader(token)}
          copyLabel={t("connections.created.other.copyHeader")}
          testId="generate-connection-header"
        />
      </div>

      <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-xs">
        <li>{t("connections.created.notes.keepOpen")}</li>
        <li>{t("connections.created.notes.cloud")}</li>
        <li>{t("connections.created.notes.organization")}</li>
      </ul>

      <div className="flex justify-end">
        <Button
          type="button"
          data-testid="generate-connection-created-done"
          onClick={onDone}
        >
          {t("connections.created.done")}
        </Button>
      </div>
    </section>
  );
}

/**
 * The owner's connections with Revoke, and the form that adds one. Where the
 * installation offers no connector (it is not opened on its own computer)
 * the form gives way to one line that says so.
 */
function ConnectionsList({
  onCreated,
}: {
  /** A connection was added: its one-time values, for the dialog to show. */
  onCreated: (created: PyGenerationConnectionCreated) => void;
}) {
  const { t } = useTranslation("generate");
  const formatters = useFormatters();
  const nameId = useId();
  const connections = useGenerationConnections();
  const { create, isPending: adding } = useCreateGenerationConnection();
  const revoke = useRevokeGenerationConnection();
  const [name, setName] = useState(SUGGESTED_CONNECTION_NAME);
  /** The code of the last refused pairing; `{ code: null }` for one without a code. */
  const [addFailure, setAddFailure] = useState<{ code: string | null } | null>(
    null,
  );
  const [revoking, setRevoking] = useState<PyGenerationConnection | null>(null);
  const [revokeFailed, setRevokeFailed] = useState(false);
  const [revokedName, setRevokedName] = useState<string | null>(null);

  if (connections.isError && !connections.data)
    return (
      <div className="space-y-2" role="alert">
        <p className="text-sm">{t("connections.loadFailed")}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void connections.refetch()}
        >
          {t("page.retry")}
        </Button>
      </div>
    );
  if (!connections.data)
    return (
      <p className="text-muted-foreground text-sm" role="status">
        {t("connections.loading")}
      </p>
    );

  const { limit, connections: listed } = connections.data;
  const address = connections.data.address ?? null;
  const atLimit = listed.length >= limit;

  const add = async () => {
    const trimmed = name.trim();
    if (!trimmed || adding || atLimit) return;
    setAddFailure(null);
    setRevokedName(null);
    try {
      onCreated(await create(trimmed));
    } catch (error) {
      // Only the refusal's code is kept, and worded at render.
      setAddFailure({ code: readApiError(error).code });
    }
  };
  const confirmRevoke = async () => {
    if (!revoking) return;
    setRevokeFailed(false);
    try {
      await revoke.mutateAsync(revoking.id);
      setRevokedName(revoking.name);
      setRevoking(null);
    } catch {
      setRevokeFailed(true);
    }
  };

  return (
    <div className="space-y-4">
      {listed.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {t("connections.list.empty")}
        </p>
      ) : (
        <ul
          className="divide-border/60 border-border/60 divide-y rounded-xl border"
          aria-label={t("connections.list.title")}
          data-testid="generate-connections-list"
        >
          {listed.map((connection) => {
            const made = messageTimestampMs(connection.created_at);
            const used = messageTimestampMs(
              connection.last_used_at ?? undefined,
            );
            return (
              <li
                key={connection.id}
                className="flex items-center gap-3 p-3"
                data-testid="generate-connection"
                data-connection-id={connection.id}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {connection.name}
                  </p>
                  {made > 0 ? (
                    <p className="text-muted-foreground text-xs">
                      {t("connections.list.made", {
                        date: formatters.dateTime(made),
                      })}
                    </p>
                  ) : null}
                  <p className="text-muted-foreground text-xs">
                    {used > 0
                      ? t("connections.list.lastUsed", {
                          date: formatters.dateTime(used),
                        })
                      : t("connections.list.neverUsed")}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={t("connections.list.revokeNamed", {
                    name: connection.name,
                  })}
                  data-testid="generate-connection-revoke"
                  onClick={() => {
                    setRevokeFailed(false);
                    setRevoking(connection);
                  }}
                >
                  {t("connections.list.revoke")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {revokedName !== null ? (
        <p
          className="text-sm"
          role="status"
          data-testid="generate-connection-revoked"
        >
          {t("connections.revoked", { name: revokedName })}
        </p>
      ) : null}

      {address === null ? (
        <p
          className="text-sm"
          role="note"
          data-testid="generate-connections-unavailable"
        >
          {t("connections.unavailable")}
        </p>
      ) : (
        <form
          className="space-y-2"
          data-testid="generate-connection-add"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <Label htmlFor={nameId}>{t("connections.add.nameLabel")}</Label>
          <div className="flex gap-2">
            <Input
              id={nameId}
              value={name}
              maxLength={MAX_CONNECTION_NAME_LENGTH}
              autoComplete="off"
              disabled={adding || atLimit}
              data-testid="generate-connection-name"
              onChange={(event) => setName(event.target.value)}
            />
            <Button
              type="submit"
              disabled={adding || atLimit || !name.trim()}
              data-testid="generate-connection-add-submit"
            >
              {adding
                ? t("connections.add.adding")
                : t("connections.add.action")}
            </Button>
          </div>
          {atLimit ? (
            <p className="text-muted-foreground text-xs" role="note">
              {t("connections.add.limit", { limit })}
            </p>
          ) : addFailure ? (
            <p
              className="text-destructive text-xs"
              role="alert"
              data-testid="generate-connection-add-failure"
            >
              {addFailureText(t, addFailure.code, limit)}
            </p>
          ) : null}
        </form>
      )}

      <ConfirmDeleteDialog
        open={revoking !== null}
        onOpenChange={(next) => {
          if (!next) setRevoking(null);
        }}
        title={t("connections.revoke.title", { name: revoking?.name ?? "" })}
        description={t("connections.revoke.description")}
        confirmLabel={t("connections.revoke.confirm")}
        onConfirm={() => void confirmRevoke()}
        pending={revoke.isPending}
        error={revokeFailed ? t("connections.revoke.failed") : null}
      />
    </div>
  );
}

/**
 * The Connections dialog of the Generate page (decisions D23 and D29): the
 * outside agent clients paired with this installation, the way to pair
 * another, and Revoke. A connection lets the person's own client, such as
 * Claude Code or the Claude desktop app, author drafts with its own model.
 *
 * A new connection's token is returned once. It is held in this component's
 * state for as long as its panel shows, and nowhere else: no store, no
 * storage, no query cache and no log. Closing the dialog, or leaving the
 * panel, drops it.
 */
export function GenerateConnectionsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation("generate");
  const [created, setCreated] = useState<PyGenerationConnectionCreated | null>(
    null,
  );
  // Dropped as soon as the dialog is closed, however it was closed.
  if (!open && created) setCreated(null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-lg"
        data-testid="generate-connections-dialog"
        // A click beside the dialog must not lose values shown only once.
        onInteractOutside={
          created ? (event) => event.preventDefault() : undefined
        }
      >
        <DialogHeader>
          <DialogTitle>{t("connections.title")}</DialogTitle>
          <DialogDescription>{t("connections.description")}</DialogDescription>
        </DialogHeader>
        {created ? (
          <ConnectionCreatedPanel
            created={created}
            onDone={() => setCreated(null)}
          />
        ) : (
          <ConnectionsList onCreated={setCreated} />
        )}
      </DialogContent>
    </Dialog>
  );
}
