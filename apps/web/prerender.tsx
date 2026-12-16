import { readFile, writeFile } from "node:fs/promises";
import { renderToString } from "react-dom/server";
import { VariantStudio } from "./src/proto/variants/VariantStudio.tsx";

// Ship the same initial screen React hydrates. Usage figures always come from the live API.
const path = "dist/index.html";
const template = await readFile(path, "utf8");
const root = '<div id="root"></div>';
if (!template.includes(root)) throw new Error("Missing dashboard mount point in the Vite build.");
const dashboard = renderToString(<VariantStudio live request={{ status: "loading" }} />);
await writeFile(path, template.replace(root, () => `<div id="root">${dashboard}</div>`));
