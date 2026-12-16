import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const all = process.argv.includes("--all");
const platforms = { win32: "windows", linux: "linux", darwin: "darwin" };
const architectures = { x64: "amd64", arm64: "arm64" };
const cwd = fileURLToPath(new URL("./runner/", import.meta.url));
mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });

for (const os of all ? Object.keys(platforms) : [process.platform]) {
  for (const arch of all ? Object.keys(architectures) : [process.arch]) {
    const GOOS = platforms[os];
    const GOARCH = architectures[arch];
    if (!GOOS || !GOARCH) throw new Error(`Unsupported runner target: ${os}/${arch}`);
    const file = `../dist/sync-${os}-${arch}${os === "win32" ? ".exe" : ""}`;
    const flags = GOOS === "windows" ? "-s -w -H=windowsgui" : "-s -w";
    execFileSync("go", ["build", "-trimpath", "-ldflags=" + flags + " -X main.releaseVersion=" + version, "-o", file, "."], {
      cwd, stdio: "inherit", env: { ...process.env, GOOS, GOARCH, CGO_ENABLED: "0" },
    });
  }
}
