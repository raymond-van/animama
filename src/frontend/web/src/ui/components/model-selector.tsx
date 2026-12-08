// Adapted from Vercel AI Elements (Apache-2.0): packages/elements/src/model-selector.tsx; modified for Animama.
// See licenses/third-party/adapted-code.md.
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/ui/components/command";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/ui/components/dialog";
import { publicResourceUrl } from "@/lib/resource-urls";
import { cn } from "@/lib/utils";

import type { ComponentProps, ReactNode } from "react";
import { useTranslation } from "react-i18next";

export type ModelSelectorProps = ComponentProps<typeof Dialog>;

export const ModelSelector = (props: ModelSelectorProps) => (
  <Dialog {...props} />
);

export type ModelSelectorTriggerProps = ComponentProps<typeof DialogTrigger>;

export const ModelSelectorTrigger = (props: ModelSelectorTriggerProps) => (
  <DialogTrigger {...props} />
);

export type ModelSelectorContentProps = ComponentProps<typeof DialogContent> & {
  title?: ReactNode;
};

export const ModelSelectorContent = ({
  className,
  children,
  title,
  ...props
}: ModelSelectorContentProps) => {
  const { t } = useTranslation("components");
  return (
    <DialogContent
      aria-describedby={undefined}
      className={cn(
        "outline-border! border-none! p-0 outline! outline-solid!",
        className,
      )}
      {...props}
    >
      <DialogTitle className="sr-only">
        {title ?? t("modelSelector.title")}
      </DialogTitle>
      <Command className="**:data-[slot=command-input-wrapper]:h-auto">
        {children}
      </Command>
    </DialogContent>
  );
};

export type ModelSelectorDialogProps = ComponentProps<typeof CommandDialog>;

export const ModelSelectorDialog = (props: ModelSelectorDialogProps) => (
  <CommandDialog {...props} />
);

export type ModelSelectorInputProps = ComponentProps<typeof CommandInput>;

export const ModelSelectorInput = ({
  className,
  ...props
}: ModelSelectorInputProps) => (
  <CommandInput className={cn("h-auto py-3.5", className)} {...props} />
);

export type ModelSelectorListProps = ComponentProps<typeof CommandList>;

export const ModelSelectorList = (props: ModelSelectorListProps) => (
  <CommandList {...props} />
);

export type ModelSelectorEmptyProps = ComponentProps<typeof CommandEmpty>;

export const ModelSelectorEmpty = (props: ModelSelectorEmptyProps) => (
  <CommandEmpty {...props} />
);

export type ModelSelectorGroupProps = ComponentProps<typeof CommandGroup>;

export const ModelSelectorGroup = (props: ModelSelectorGroupProps) => (
  <CommandGroup {...props} />
);

export type ModelSelectorItemProps = ComponentProps<typeof CommandItem>;

export const ModelSelectorItem = (props: ModelSelectorItemProps) => (
  <CommandItem {...props} />
);

export type ModelSelectorShortcutProps = ComponentProps<typeof CommandShortcut>;

export const ModelSelectorShortcut = (props: ModelSelectorShortcutProps) => (
  <CommandShortcut {...props} />
);

export type ModelSelectorSeparatorProps = ComponentProps<
  typeof CommandSeparator
>;

export const ModelSelectorSeparator = (props: ModelSelectorSeparatorProps) => (
  <CommandSeparator {...props} />
);

export type ModelSelectorLogoProps = Omit<
  ComponentProps<"span">,
  "children"
> & {
  provider:
    | "moonshotai-cn"
    | "lucidquery"
    | "moonshotai"
    | "zai-coding-plan"
    | "alibaba"
    | "xai"
    | "vultr"
    | "nvidia"
    | "upstage"
    | "groq"
    | "github-copilot"
    | "mistral"
    | "vercel"
    | "nebius"
    | "deepseek"
    | "alibaba-cn"
    | "google-vertex-anthropic"
    | "venice"
    | "chutes"
    | "cortecs"
    | "github-models"
    | "togetherai"
    | "azure"
    | "baseten"
    | "huggingface"
    | "opencode"
    | "fastrouter"
    | "google"
    | "google-vertex"
    | "cloudflare-workers-ai"
    | "inception"
    | "wandb"
    | "openai"
    | "zhipuai-coding-plan"
    | "perplexity"
    | "openrouter"
    | "zenmux"
    | "v0"
    | "iflowcn"
    | "synthetic"
    | "deepinfra"
    | "zhipuai"
    | "submodel"
    | "zai"
    | "inference"
    | "requesty"
    | "morph"
    | "lmstudio"
    | "anthropic"
    | "aihubmix"
    | "fireworks-ai"
    | "modelscope"
    | "llama"
    | "scaleway"
    | "amazon-bedrock"
    | "cerebras"
    // oxlint-disable-next-line typescript-eslint(ban-types) -- intentional pattern for autocomplete-friendly string union
    | (string & {});
};

// Match the provider marks emitted by the backend model catalog. Unknown
// adapters retain the local initial fallback without constructing an asset URL.
const PROVIDER_LOGOS = new Set([
  "openai",
  "anthropic",
  "google",
  "xai",
  "groq",
  "deepseek",
  "huggingface",
  "openrouter",
  "nim",
  "ollama",
  "lmstudio",
  "llamacpp",
]);

// Full-colour marks keep their colours in dark mode instead of being inverted.
const FULL_COLOUR_LOGOS = new Set(["llamacpp"]);

/** Bundled provider marks work offline in both web and desktop builds. */
export const ModelSelectorLogo = ({
  provider,
  className,
  ...props
}: ModelSelectorLogoProps) => {
  const { t } = useTranslation("components");
  const normalizedProvider = provider.trim().toLowerCase();
  const hasLogo = PROVIDER_LOGOS.has(normalizedProvider);
  return (
    <span
      {...props}
      role="img"
      aria-label={t("modelSelector.providerLogo", { provider })}
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center",
        !hasLogo &&
          "rounded-sm border border-current/30 text-[9px] leading-none font-semibold",
        className,
      )}
    >
      {hasLogo ? (
        <img
          src={publicResourceUrl(`provider-logos/${normalizedProvider}.svg`)}
          alt=""
          aria-hidden="true"
          className={cn(
            "size-full object-contain",
            !FULL_COLOUR_LOGOS.has(normalizedProvider) && "dark:invert",
          )}
          width={16}
          height={16}
        />
      ) : (
        provider.trim().slice(0, 1).toUpperCase() || "?"
      )}
    </span>
  );
};

export type ModelSelectorLogoGroupProps = ComponentProps<"div">;

export const ModelSelectorLogoGroup = ({
  className,
  ...props
}: ModelSelectorLogoGroupProps) => (
  <div
    className={cn(
      "[&>span]:bg-background flex shrink-0 items-center -space-x-1 [&>span]:rounded-full [&>span]:p-px [&>span]:ring-1",
      className,
    )}
    {...props}
  />
);

export type ModelSelectorNameProps = ComponentProps<"span">;

export const ModelSelectorName = ({
  className,
  ...props
}: ModelSelectorNameProps) => (
  <span className={cn("flex-1 truncate text-left", className)} {...props} />
);
