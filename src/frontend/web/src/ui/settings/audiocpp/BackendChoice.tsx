import { useTranslation } from "react-i18next";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui/components/select";
import type { AudiocppBackend } from "../../../../../shared/desktop-runtime";

/** Backends the owner can pick off macOS, where Metal is the only one. */
const CHOOSABLE_BACKENDS = [
  "cpu",
  "vulkan",
  "cuda",
] as const satisfies readonly AudiocppBackend[];

/** The ggml backend for the owner's audio.cpp build, asked only off macOS. */
export function BackendChoice({
  value,
  onChange,
  disabled,
}: {
  value: AudiocppBackend;
  onChange: (backend: AudiocppBackend) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation("voice");
  return (
    <div className="mr-auto flex items-center gap-2 text-xs">
      <Select
        value={value}
        onValueChange={(next) => onChange(next as AudiocppBackend)}
        disabled={disabled}
      >
        <SelectTrigger
          size="sm"
          className="w-32"
          aria-label={t("audiocpp.config.backend")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {CHOOSABLE_BACKENDS.map((option) => (
            <SelectItem key={option} value={option}>
              {t(`audiocpp.config.backends.${option}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className="text-muted-foreground">
        {t("audiocpp.config.backendHelp")}
      </span>
    </div>
  );
}
