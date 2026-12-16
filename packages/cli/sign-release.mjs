import { createHash, createPublicKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Run on the signing machine against the extracted, tested npm archive.
const root = resolve(process.argv[2]);
const output = new URL("../../apps/web/public/updates/", import.meta.url);
const key = readFileSync(join(homedir(), ".config/quotanerf-release/signing.pem"));
const pin = readFileSync(new URL("./runner/release.pub", import.meta.url), "utf8").trim();
const { x } = createPublicKey(key).export({ format: "jwk" });
if (Buffer.from(x, "base64url").toString("hex") !== pin) throw Error("Wrong release signing key");
const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (name !== "quotanerf" || !/^\d+\.\d+\.\d+$/.test(version)) throw Error("Expected a stable QuotaNerf release");

mkdirSync(output, { recursive: true });
for (const os of ["win32", "linux", "darwin"]) {
  for (const arch of ["x64", "arm64"]) {
    const target = `${os === "win32" ? "windows" : os}-${arch === "x64" ? "amd64" : arch}`;
    const binary = readFileSync(join(root, "dist", `sync-${os}-${arch}${os === "win32" ? ".exe" : ""}`));
    const hash = createHash("sha256").update(binary).digest("hex");
    const message = Buffer.from(`quotanerf-v1:${target}:${version}:${hash}`);
    const signature = sign(null, message, key).toString("hex");
    writeFileSync(new URL(hash + ".bin", output), binary);
    writeFileSync(new URL(target + ".json", output), JSON.stringify({ version, sha256: hash, signature }));
  }
}
