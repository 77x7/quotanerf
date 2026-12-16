import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { VariantStudio } from "./variants/VariantStudio.tsx";
import { demoQuorum, studioData } from "./demo.ts";
import "./proto.css";

const rootEl = document.getElementById("root");
if (rootEl !== null) {
  const params = new URLSearchParams(location.search);
  const root = createRoot(rootEl);
  const initialTakeover = params.get("v") === "2";
  if (import.meta.env.DEV && params.has("data")) {
    void import("./stress-data.tsx").then(({ StressStudio }) =>
      root.render(<StrictMode><StressStudio initialTakeover={initialTakeover} /></StrictMode>),
    );
  } else {
    root.render(<StrictMode><VariantStudio data={studioData} quorum={demoQuorum} initialTakeover={initialTakeover} /></StrictMode>);
  }
}
