import { ClipboardCheck, MessagesSquare, MoonStar } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useFormatters } from "@animama/product-ui/i18n";

import type { ProjectionReadState } from "@/query/hooks/useProjection";
import { useProjectionModelView } from "@/query/hooks/useProjectionModelView";
import { cn } from "@/lib/utils";
import { AppShellPage } from "@/ui/app/AppShellPage";
import { Button } from "@/ui/components/button";
import { SidebarMenuButton } from "@/ui/sidebar/SidebarMenuButton";

type MoonDenPageProps = {
  state?: ProjectionReadState;
  isLoading?: boolean;
};

type ProjectionNoticeState =
  | Exclude<ProjectionReadState, { status: "current" }>
  | { status: "loading" };

function SourceTime({
  value,
  className,
}: {
  value: string;
  className?: string;
}) {
  const { t } = useTranslation("moonDen");
  const { dateTime } = useFormatters();
  return (
    <span className={cn("text-muted-foreground text-xs", className)}>
      {t("snapshot.sourceTime")}{" "}
      <time dateTime={value}>{dateTime(Date.parse(value))}</time>
    </span>
  );
}

function ProjectionNotice({ state }: { state: ProjectionNoticeState }) {
  const { t } = useTranslation("moonDen");
  const copy =
    state.status === "not-enabled"
      ? {
          title: t("states.notEnabled.title"),
          description: t("states.notEnabled.description"),
        }
      : state.status === "owner-required"
        ? {
            title: t("states.ownerRequired.title"),
            description: t("states.ownerRequired.description"),
          }
        : state.status === "unavailable"
          ? {
              title: t("states.unavailable.title"),
              description: t("states.unavailable.description"),
            }
          : {
              title: t("states.loading.title"),
              description: t("states.loading.description"),
            };
  return (
    <section
      role="status"
      className="border-border bg-muted/40 max-w-2xl rounded-2xl border border-dashed p-6"
    >
      <h2 className="text-foreground text-base font-semibold">{copy.title}</h2>
      <p className="text-muted-foreground mt-2 text-sm leading-6">
        {copy.description}
      </p>
    </section>
  );
}

/** Ask once about the current bounded snapshot; no ambient model calls or retained transcript. */
function MoonDenAskPanel({
  state,
}: {
  state: ProjectionReadState | undefined;
}) {
  const { t } = useTranslation("moonDen");
  const { dateTime } = useFormatters();
  const model = useProjectionModelView(state);
  const errorKey =
    model.error === "too-large"
      ? "tooLarge"
      : model.error === "snapshot-changed"
        ? "snapshotChanged"
        : model.error === "busy"
          ? "busy"
          : model.error === "owner-required"
            ? "ownerRequired"
            : "unavailable";
  return (
    <section
      aria-labelledby="moon-den-ask"
      className="border-border bg-card max-w-2xl rounded-2xl border p-4"
    >
      <h2 id="moon-den-ask" className="text-base font-semibold">
        {t("ask.title")}
      </h2>
      <p className="text-muted-foreground mt-1 text-sm">
        {t("ask.description")}
      </p>
      <p className="text-muted-foreground mt-1 text-xs">{t("ask.privacy")}</p>
      <p className="text-muted-foreground mt-2 text-xs leading-5">
        {t("ask.resourceHint")}
      </p>
      <form
        className="mt-4"
        aria-busy={model.isPending}
        onSubmit={(event) => {
          event.preventDefault();
          void model.ask();
        }}
      >
        <label htmlFor="moon-den-question" className="text-sm font-medium">
          {t("ask.label")}
        </label>
        <textarea
          id="moon-den-question"
          className="border-input bg-background placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 mt-2 min-h-28 w-full resize-y rounded-xl border px-3 py-2 text-sm leading-6 outline-none focus-visible:ring-[3px]"
          value={model.question}
          onChange={(event) => model.setQuestion(event.target.value)}
          maxLength={4000}
          readOnly={model.isPending}
          aria-describedby="moon-den-question-limit"
          placeholder={t("ask.placeholder")}
        />
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <span
            id="moon-den-question-limit"
            className="text-muted-foreground text-xs"
          >
            {t("ask.characterCount", { used: model.question.length })}
          </span>
          <div className="flex items-center gap-2">
            {model.isPending ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={model.stop}
              >
                {t("ask.stop")}
              </Button>
            ) : null}
            <Button type="submit" size="sm" disabled={!model.canAsk}>
              {t("ask.button")}
            </Button>
          </div>
        </div>
      </form>
      {model.isPending ? (
        <p role="status" className="text-muted-foreground mt-3 text-sm">
          {t("ask.pending")}
        </p>
      ) : null}
      {model.error ? (
        <p role="alert" className="text-destructive mt-3 text-sm">
          {t(`ask.errors.${errorKey}`)}
        </p>
      ) : null}
      {model.answer ? (
        <section
          aria-labelledby="moon-den-answer"
          className="border-border bg-muted/30 mt-4 rounded-xl border p-4"
        >
          <h3 id="moon-den-answer" className="text-sm font-semibold">
            {t("ask.answerTitle")}
          </h3>
          <p className="text-muted-foreground mt-1 text-xs">
            {t("ask.aboutSnapshot")}{" "}
            <time dateTime={model.answer.sourceGeneratedAt}>
              {dateTime(Date.parse(model.answer.sourceGeneratedAt))}
            </time>
          </p>
          <p className="mt-3 text-sm leading-6 whitespace-pre-wrap">
            {model.answer.text}
          </p>
        </section>
      ) : null}
    </section>
  );
}

/** Present one bounded den snapshot without chat, memory, link, or task affordances. */
export function MoonDenPage({ state, isLoading }: MoonDenPageProps) {
  const { t } = useTranslation("moonDen");
  const current = state?.status === "current" ? state : null;
  const noticeState: ProjectionNoticeState =
    state?.status === "not-enabled" ||
    state?.status === "owner-required" ||
    state?.status === "unavailable"
      ? state
      : { status: isLoading ? "loading" : "unavailable" };
  return (
    <AppShellPage contentClassName="max-w-6xl gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <SidebarMenuButton />
          <div className="bg-primary/10 text-primary flex size-10 shrink-0 items-center justify-center rounded-xl">
            <MoonStar aria-hidden="true" className="size-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight">
              {t("title")}
            </h1>
            <p className="text-muted-foreground mt-1 text-sm">
              {t("subtitle")}
            </p>
          </div>
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full border px-3 py-1 text-xs font-medium",
            current
              ? "border-emerald-700/30 bg-emerald-100 text-emerald-900 dark:border-emerald-300/30 dark:bg-emerald-950 dark:text-emerald-100"
              : "border-border bg-muted text-muted-foreground",
          )}
        >
          {current ? t("status.current") : t("status.notCurrent")}
        </span>
      </header>

      {!current ? (
        <ProjectionNotice state={noticeState} />
      ) : (
        <>
          <section
            aria-labelledby="moon-den-binding"
            className="border-border bg-card rounded-2xl border p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="moon-den-binding" className="text-sm font-semibold">
                {t("configuration.title")}
              </h2>
              <SourceTime value={current.snapshot.source_generated_at} />
            </div>
            <dl className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-muted-foreground text-xs font-medium">
                  {t("configuration.room")}
                </dt>
                <dd className="mt-1 font-mono text-sm break-words">
                  {current.snapshot.room_id}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground text-xs font-medium">
                  {t("configuration.channel")}
                </dt>
                <dd className="mt-1 font-mono text-sm break-words">
                  {current.snapshot.channel_id}
                </dd>
              </div>
            </dl>
          </section>

          <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(18rem,0.75fr)]">
            <section aria-labelledby="moon-den-messages" className="min-w-0">
              <div className="mb-3 flex items-center gap-2">
                <MessagesSquare
                  aria-hidden="true"
                  className="text-primary size-4"
                />
                <div>
                  <h2
                    id="moon-den-messages"
                    className="text-base font-semibold"
                  >
                    {t("messages.title")}
                  </h2>
                  <p className="text-muted-foreground text-xs">
                    {t("messages.description")}
                  </p>
                </div>
              </div>
              {current.snapshot.messages.length === 0 ? (
                <p className="border-border bg-muted/30 text-muted-foreground rounded-xl border border-dashed p-4 text-sm">
                  {t("messages.empty")}
                </p>
              ) : (
                <ol className="space-y-3">
                  {current.snapshot.messages.map((message, index) => (
                    <li
                      key={`${current.snapshot.revision}:${index}`}
                      className="border-border bg-card rounded-xl border p-4"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                        <span className="font-medium break-words">
                          {message.sender}
                        </span>
                        <SourceTime
                          value={current.snapshot.source_generated_at}
                        />
                      </div>
                      <p className="mt-2 text-sm leading-6 [overflow-wrap:anywhere] break-words whitespace-pre-wrap">
                        {message.body}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            <section
              aria-labelledby="moon-den-reports"
              className="min-w-0 space-y-3 xl:sticky xl:top-4"
            >
              <div className="flex items-center gap-2">
                <ClipboardCheck
                  aria-hidden="true"
                  className="text-primary size-4"
                />
                <div>
                  <h2 id="moon-den-reports" className="text-base font-semibold">
                    {t("reports.title")}
                  </h2>
                  <p className="text-muted-foreground text-xs">
                    {t("reports.description")}
                  </p>
                </div>
              </div>
              {current.snapshot.report_cards.length === 0 ? (
                <p className="border-border bg-muted/30 text-muted-foreground rounded-xl border border-dashed p-4 text-sm">
                  {t("reports.empty")}
                </p>
              ) : (
                current.snapshot.report_cards.map((card, index) => (
                  <article
                    key={`${current.snapshot.revision}:${index}`}
                    className="border-border bg-card rounded-xl border p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium">
                        {t("reports.route")}
                      </span>
                      <span className="rounded-full border border-indigo-700/25 bg-indigo-100 px-2 py-0.5 text-xs font-medium text-indigo-900 dark:border-indigo-300/25 dark:bg-indigo-950 dark:text-indigo-100">
                        {t("reports.new")}
                      </span>
                    </div>
                    <SourceTime
                      value={current.snapshot.source_generated_at}
                      className="mt-1 block"
                    />
                    <p className="mt-3 text-sm leading-6 [overflow-wrap:anywhere] break-words whitespace-pre-wrap">
                      {card.report}
                    </p>
                    <details className="border-border mt-3 rounded-lg border p-3">
                      <summary className="cursor-pointer text-sm font-medium">
                        {t("reports.evidence", {
                          evidenceCount: card.report_evidence.length,
                        })}
                      </summary>
                      <p className="text-muted-foreground mt-2 text-xs leading-5">
                        {t("reports.evidenceHint")}
                      </p>
                      {card.report_evidence.length > 0 ? (
                        <ul className="mt-2 space-y-2">
                          {card.report_evidence.map(
                            (evidence, evidenceIndex) => (
                              <li
                                key={`${evidenceIndex}:${evidence.kind}:${evidence.value}`}
                              >
                                <code className="bg-muted block rounded px-2 py-1.5 text-xs break-all whitespace-pre-wrap">
                                  {evidence.kind}:{evidence.value}
                                </code>
                              </li>
                            ),
                          )}
                        </ul>
                      ) : null}
                    </details>
                  </article>
                ))
              )}
            </section>
          </div>

          <MoonDenAskPanel state={state} />
        </>
      )}
    </AppShellPage>
  );
}
