import { createFileRoute } from "@tanstack/react-router";

import { useProjection } from "@/query/hooks/useProjection";
import { MoonDenPage } from "@/ui/moon-den/MoonDenPage";

export const Route = createFileRoute("/_app/moon-den")({
  component: MoonDenRoute,
});

/** Independent owner projection surface; deliberately outside Anima chat routes. */
function MoonDenRoute() {
  const projection = useProjection();
  return (
    <MoonDenPage state={projection.data} isLoading={projection.isPending} />
  );
}
