import { useEffect, useState } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { fetchDashboardSummary } from "./api.ts";
import { VariantStudio, type SummaryRequest } from "./proto/variants/VariantStudio.tsx";
import type { DashboardSummaryResponse } from "@quotanerf/shared";
import "./proto/proto.css";

const SUMMARY_TIMEOUT_MS = 20_000;

// Start the first summary request at module load instead of after hydration, so the API round
// trip overlaps React's download and hydrate. index.html preloads the same URL with matching
// mode and credentials, so this fetch reuses that response. This module is client-only:
// prerender.tsx renders VariantStudio directly and never imports it.
let initialSummary: Promise<DashboardSummaryResponse> | null = fetchDashboardSummary(
  AbortSignal.timeout(SUMMARY_TIMEOUT_MS),
);
// Mark the rejection handled until the effect subscribes, so an early failure is not logged.
initialSummary.catch(() => {});

function Dashboard() {
  const [request, setRequest] = useState<SummaryRequest>({ status: "loading" });
  useEffect(() => {
    if (request.status !== "loading") return;
    const controller = new AbortController();
    // The eager request serves the first load only; a retry fetches fresh data.
    const summary =
      initialSummary ??
      fetchDashboardSummary(AbortSignal.any([controller.signal, AbortSignal.timeout(SUMMARY_TIMEOUT_MS)]));
    initialSummary = null;
    void summary.then(
      ({ summaries, activity_24h }) => {
        if (!controller.signal.aborted) setRequest({ status: "ready", summaries, activity: activity_24h });
      },
      () => {
        if (!controller.signal.aborted) {
          setRequest({ status: "error", retry: () => setRequest({ status: "loading" }) });
        }
      },
    );
    return () => controller.abort();
  }, [request.status]);
  return <VariantStudio live request={request} />;
}

const root = document.getElementById("root")!;
if (import.meta.env.DEV) createRoot(root).render(<Dashboard />);
else hydrateRoot(root, <Dashboard />);
