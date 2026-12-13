import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {
  PyGenerationDraft,
  PyGenerationMessage,
} from "@animama/runtime-contracts/api-types";

import {
  useGenerationConversation,
  useGenerationConversations,
} from "@/query/hooks/useGeneration";
import { useGenerationConnections } from "@/query/hooks/useGenerationConnections";
import {
  generationRunDraftIds,
  generationRunWorkingDraftIds,
} from "@/stores/generation-store";
import { AppShellPage } from "@/ui/app/AppShellPage";
import { Button } from "@/ui/components/button";
import {
  CreatorFloatingPanel,
  CreatorLoading,
  CreatorWorkspaceShell,
} from "@/ui/content-creator";
import { SidebarMenuButton } from "@/ui/sidebar/SidebarMenuButton";
import { GenerateConnectionsDialog } from "./connections/GenerateConnectionsDialog";
import { useConnectorWork } from "./connections/useConnectorWork";
import { GenerateDraftList } from "./GenerateDraftList";
import { GenerateConversationMenu, GenerateHeader } from "./GenerateHeader";
import { GenerateModelControl } from "./GenerateModelControl";
import {
  GeneratePreviewControls,
  GeneratePreviewProvider,
  GeneratePreviewStage,
  useGeneratePreviewAvatarExpressions,
  useGeneratePreviewPlayer,
} from "./GeneratePreview";
import { GenerateSetup } from "./GenerateSetup";
import { draftBatchInfo } from "./generationBatch";
import { GenerateConversationWithReferences } from "./references/GenerateConversationWithReferences";
import { useDraftEffects, type DraftEffectsView } from "./useDraftEffects";
import { useDraftWorker } from "./useDraftWorker";
import {
  useGenerationConversationChoice,
  type GenerationConversationChoice,
  type OpenGenerationConversation,
} from "./useGenerationConversationChoice";
import {
  useGenerationModel,
  type GenerationModelChoice,
} from "./useGenerationModel";
import { useGenerationRun } from "./useGenerationRun";
import { useSelectedDraft } from "./useSelectedDraft";

/** The creators' full-bleed page: the stage fills it and panels float above. */
const STAGE_PAGE = {
  sidebarBehavior: "adaptive-canvas",
  className: "overflow-hidden",
  contentClassName: "h-full max-w-none gap-0 px-0 py-0 md:px-0 lg:px-0",
} as const;

/** One array for every render without drafts, so their readers stay still. */
const NO_DRAFTS: readonly PyGenerationDraft[] = [];
const NO_MESSAGES: readonly PyGenerationMessage[] = [];

/** What the workspace takes from the page above its preview. */
type GenerateWorkspaceProps = {
  modelChoice: GenerationModelChoice;
  conversations: GenerationConversationChoice;
  onOpenSetup: () => void;
  /** Open the Connections dialog, which the page holds above its workspace. */
  onOpenConnections: () => void;
  /**
   * At least one connection exists: the workspace then holds the long poll
   * through which paired clients' drafts are checked and drawn.
   */
  hasConnections: boolean;
};

/**
 * One conversation's workspace inside the preview that plays its drafts. The
 * conversation and the selection are read here, above the preview provider:
 * the provider mounts the selected draft's effects (R5.3), so it has to know
 * the selection that the workspace inside it shows and changes.
 */
function GenerateConversationWorkspace(props: GenerateWorkspaceProps) {
  const { conversationId } = props.conversations;
  const conversation = useGenerationConversation(conversationId);
  const snapshot = conversation.data;
  const drafts = snapshot?.drafts ?? NO_DRAFTS;
  const selection = useSelectedDraft(conversationId, snapshot);
  const effects = useDraftEffects(drafts, selection[0]);
  return (
    <GeneratePreviewProvider sandboxEntries={effects.sandboxEntries}>
      <GenerateWorkspace
        {...props}
        conversation={conversation}
        selection={selection}
        effects={effects.byDraft}
      />
    </GeneratePreviewProvider>
  );
}

/**
 * The three areas around the stage: the conversation, the preview and the
 * drafts, wired to one conversation's run and to the page's draft worker.
 * Rendered inside the preview provider, whose Avatar the run and the checks
 * read expression names from.
 *
 * It also works without a model for the assistant, for a person whose own
 * agent client writes the drafts (decision D26): the request field is then
 * off. A paired client's conversation never takes a request, whatever the
 * model: its drafts are that client's to write (decision D25).
 */
function GenerateWorkspace({
  modelChoice,
  conversations,
  onOpenSetup,
  onOpenConnections,
  hasConnections,
  conversation,
  selection,
  effects,
}: GenerateWorkspaceProps & {
  /** The open conversation, as read above the preview provider. */
  conversation: ReturnType<typeof useGenerationConversation>;
  /** The selected draft and how to change the selection (`useSelectedDraft`). */
  selection: ReturnType<typeof useSelectedDraft>;
  /** What each draft that plays effects shows of them, by draft id. */
  effects: DraftEffectsView["byDraft"];
}) {
  const { t } = useTranslation("generate");
  const { conversationId } = conversations;
  const snapshot = conversation.data;
  const drafts = snapshot?.drafts ?? NO_DRAFTS;
  const expressions = useGeneratePreviewAvatarExpressions();
  // Opened from the header, and from a failed run's "Choose another model".
  const [modelControlOpen, setModelControlOpen] = useState(false);
  // The kind a new draft is written as (R7.2); a conversation's drafts may
  // be of both kinds.
  const [newDraftKind, setNewDraftKind] = useState<"gesture" | "reaction">(
    "gesture",
  );
  // Known from the list before the conversation itself is read.
  const scope =
    snapshot?.conversation.scope ??
    conversations.conversations.find(({ id }) => id === conversationId)?.scope;
  const connection = scope?.kind === "connector" ? scope : null;
  const controller = useGenerationRun({
    conversationId,
    // A paired client's conversation takes no in-app run, and without a
    // model none can start.
    modelProviderId: connection ? null : (modelChoice.model?.id ?? null),
    reasoningEffort: modelChoice.effort,
    avatarExpressionNames: expressions?.names ?? null,
    arkitNames: expressions?.arkitNames,
  });
  // Nothing in it and nothing being written: a conversation the page may
  // leave for one a client has just written to.
  const idleAndEmpty =
    Boolean(snapshot) &&
    snapshot?.messages.length === 0 &&
    drafts.length === 0 &&
    !controller.run.running;
  const connectorWork = useConnectorWork({
    enabled: hasConnections,
    onConversationsChanged: (changed) => {
      // The latest change is last. A conversation that holds anything is
      // never left behind the person's back.
      const latest = changed.at(-1);
      if (idleAndEmpty && latest) conversations.open(latest);
    },
  });
  const worker = useDraftWorker({
    conversationId,
    drafts,
    // `undefined` while the Avatar loads; `null` when none can be shown.
    avatarExpressionNames: expressions ? expressions.names : expressions,
    connectorWork,
  });
  const [selectedDraft, selectDraft] = selection;
  const validation = selectedDraft
    ? worker.validations[selectedDraft.id]
    : undefined;
  const player = useGeneratePreviewPlayer(selectedDraft, validation);
  const { running, batch, draftPhases, itemFailures } = controller.run;
  // Each batch draft's brief, step and failure: from the run in flight, and
  // from the stored turns after a reload.
  const messages = snapshot?.messages ?? NO_MESSAGES;
  const batchInfo = useMemo(
    () =>
      draftBatchInfo({
        drafts,
        messages,
        run: { running, batch, draftPhases, itemFailures },
      }),
    [drafts, messages, running, batch, draftPhases, itemFailures],
  );
  // A run closes the model control for good: left open in state, it would
  // open again by itself when the run ends.
  if (running && modelControlOpen) setModelControlOpen(false);
  const opening = !snapshot && !conversation.isError;
  const title = snapshot?.conversation.title.trim();
  // Why the conversation takes no request, where it takes none.
  const requestsOff = connection
    ? {
        note: (
          <p>
            {t("composer.off.connector", { name: connection.connection_name })}
          </p>
        ),
        emptyTitle: t("transcript.connectorTitle", {
          name: connection.connection_name,
        }),
        emptyDescription: t("transcript.connectorDescription"),
      }
    : !modelChoice.model
      ? {
          note: (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <p className="min-w-0 flex-1">{t("composer.off.noModel")}</p>
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto shrink-0 p-0 text-xs"
                data-testid="generate-requests-off-setup"
                onClick={onOpenSetup}
              >
                {t("model.setup")}
              </Button>
            </div>
          ),
          emptyTitle: t("transcript.noModelTitle"),
          emptyDescription: t("transcript.noModelDescription"),
        }
      : undefined;

  return (
    <CreatorWorkspaceShell
      canvas={
        <GeneratePreviewStage
          draft={selectedDraft}
          validation={validation}
          player={player}
          hasDrafts={drafts.length > 0}
        />
      }
      toolbar={
        <GenerateHeader
          conversationMenu={
            <GenerateConversationMenu
              choice={conversations}
              running={running}
              currentIsEmpty={
                !snapshot ||
                (snapshot.messages.length === 0 && drafts.length === 0)
              }
            />
          }
          modelControl={
            <GenerateModelControl
              choice={modelChoice}
              disabled={running}
              onOpenSetup={onOpenSetup}
              usage={snapshot?.usage}
              open={modelControlOpen}
              onOpenChange={setModelControlOpen}
            />
          }
          onOpenConnections={onOpenConnections}
        />
      }
      leftPanelLabel={t("page.panels.conversation")}
      rightPanelLabel={t("page.panels.drafts")}
      leftPanelWidth={440}
      leftPanel={
        <CreatorFloatingPanel
          title={t("page.panels.conversation")}
          summary={title || t("header.untitled")}
          bodyClassName="flex flex-col overflow-hidden p-0"
        >
          <GenerateConversationWithReferences
            // Another conversation starts with an empty request field and
            // no references.
            key={conversationId ?? "none"}
            conversationId={conversationId}
            model={modelChoice.model}
            snapshot={snapshot}
            isLoading={opening}
            loadFailed={conversation.isError && !snapshot}
            onReload={() => void conversation.refetch()}
            controller={controller}
            selectedDraft={selectedDraft}
            onStartNewDraft={() => selectDraft(null)}
            onChooseModel={() => setModelControlOpen(true)}
            framesStatus={worker.frames.status}
            newDraftKind={{ value: newDraftKind, onChange: setNewDraftKind }}
            requestsOff={requestsOff}
          />
        </CreatorFloatingPanel>
      }
      rightPanel={
        <CreatorFloatingPanel
          title={t("page.panels.drafts")}
          summary={t("drafts.count", { count: drafts.length })}
          bodyClassName="overflow-y-auto"
        >
          <GenerateDraftList
            drafts={drafts}
            isLoading={opening}
            loadFailed={conversation.isError && !snapshot}
            worker={worker}
            selectedDraftId={selectedDraft?.id ?? null}
            onSelect={selectDraft}
            running={running}
            runDraftIds={generationRunDraftIds(controller.run)}
            workingDraftIds={generationRunWorkingDraftIds(controller.run)}
            batchInfo={batchInfo}
            effects={effects}
          />
        </CreatorFloatingPanel>
      }
      canvasControls={<GeneratePreviewControls playable={player.playable} />}
    />
  );
}

/** A page-level failure with one way on. */
function GeneratePageNotice({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation("generate");
  return (
    <div className="flex items-start gap-2">
      <SidebarMenuButton />
      <div className="space-y-3" role="alert">
        <h1 className="text-lg font-semibold">{t("page.title")}</h1>
        <p className="text-muted-foreground text-sm">{message}</p>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          {t("page.retry")}
        </Button>
      </div>
    </div>
  );
}

/**
 * The page once it has something to show: a model for the assistant, or a
 * connection whose drafts it lists. Its conversations and workspace.
 */
function GenerateConversations({
  modelChoice,
  openConversation,
  onOpenSetup,
  onOpenConnections,
  hasConnections,
}: Omit<GenerateWorkspaceProps, "conversations"> & {
  /** The open conversation's id, held by the page across Model setup. */
  openConversation: OpenGenerationConversation;
}) {
  const { t } = useTranslation("generate");
  const conversations = useGenerationConversationChoice(openConversation);
  if (conversations.isError && !conversations.conversationId)
    return (
      <AppShellPage>
        <GeneratePageNotice
          message={t("page.conversationsFailed")}
          onRetry={conversations.retry}
        />
      </AppShellPage>
    );
  return (
    <AppShellPage {...STAGE_PAGE}>
      {conversations.conversationId ? (
        <GenerateConversationWorkspace
          modelChoice={modelChoice}
          conversations={conversations}
          onOpenSetup={onOpenSetup}
          onOpenConnections={onOpenConnections}
          hasConnections={hasConnections}
        />
      ) : (
        <CreatorLoading message={t("page.loading")} />
      )}
    </AppShellPage>
  );
}

/**
 * The Generate page (R1.1): a conversation with the content assistant, an
 * Avatar preview and the conversation's drafts. With neither a usable model
 * nor a connection it shows setup instead (R1.4), which the model control
 * reopens later. A connection alone is enough for the workspace: a paired
 * client's drafts are checked, previewed and saved there without a model. So
 * is a conversation a client wrote, after its connection was revoked.
 *
 * The Connections dialog is the page's own, above setup and the workspace:
 * adding the first connection replaces setup with the workspace, and the
 * dialog, which shows the new connection's token once, has to stay open
 * across that.
 */
export function GeneratePage() {
  const { t } = useTranslation("generate");
  const modelChoice = useGenerationModel();
  const connections = useGenerationConnections();
  const [setupOpen, setSetupOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  // Held here, above the workspace, so the conversation the person had open
  // is the one they return to from Model setup.
  const openConversation = useState<string | null>(null);
  const hasConnections = (connections.data?.connections.length ?? 0) > 0;
  // A client's conversations outlive its connection. Their drafts stay the
  // person's to preview, save or discard, so they keep the workspace too.
  const conversationList = useGenerationConversations();
  const hasClientConversations = (conversationList.data ?? []).some(
    ({ scope }) => scope.kind === "connector",
  );
  const hasWorkspace =
    Boolean(modelChoice.model) || hasConnections || hasClientConversations;
  const openConnections = () => setConnectionsOpen(true);

  let content: ReactNode;
  // Without a model, the connections and what they wrote decide between
  // setup and the workspace.
  if (
    modelChoice.isPending ||
    (!modelChoice.model &&
      (connections.isLoading || conversationList.isLoading))
  )
    content = (
      <AppShellPage {...STAGE_PAGE}>
        <CreatorLoading message={t("page.loading")} />
      </AppShellPage>
    );
  else if (modelChoice.isError && !modelChoice.model)
    content = (
      <AppShellPage>
        <GeneratePageNotice
          message={t("page.modelsFailed")}
          onRetry={modelChoice.retry}
        />
      </AppShellPage>
    );
  else if (!hasWorkspace || setupOpen)
    content = (
      <AppShellPage>
        <GenerateSetup
          choice={modelChoice}
          onDone={() => setSetupOpen(false)}
          canLeave={hasWorkspace}
          onOpenConnections={openConnections}
        />
      </AppShellPage>
    );
  else
    content = (
      <GenerateConversations
        modelChoice={modelChoice}
        openConversation={openConversation}
        onOpenSetup={() => setSetupOpen(true)}
        onOpenConnections={openConnections}
        hasConnections={hasConnections}
      />
    );
  return (
    <>
      {content}
      <GenerateConnectionsDialog
        open={connectionsOpen}
        onOpenChange={setConnectionsOpen}
      />
    </>
  );
}
