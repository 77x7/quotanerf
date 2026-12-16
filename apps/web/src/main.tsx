import { useEffect, useState } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { fetchDashboardSummary } from "./api.ts";
import { VariantStudio, type SummaryRequest } from "./proto/variants/VariantStudio.tsx";
import "./proto/proto.css";

function Dashboard() {
  const [request, setRequest] = useState<SummaryRequest>({ status: "loading" });
  useEffect(() => {
    if (request.status !== "loading") return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    void fetchDashboardSummary(signal).then(
      ({ summaries, activity_24h }) => setRequest({ status: "ready", summaries, activity: activity_24h }),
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
