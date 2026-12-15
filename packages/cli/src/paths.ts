import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Credential files that QuotaNerf is structurally prohibited from ever opening.
 * Checked on both lexical paths and symlink-resolved targets on every CLI read/write
 * so an accidental bug or symlink cannot violate the zero-credential-access guarantee.
 */
const FORBIDDEN_CREDENTIAL_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[\\/])auth\.json$/i,
  /(?:^|[\\/])\.credentials\.json$/i,
  /(?:^|[\\/])\.claude\.json$/i,
  /(?:^|[\\/])credentials\.json$/i,
  /(?:^|[\\/])antigravity-oauth-token$/i,
  /(?:^|[\\/])oauth[_-]?token/i,
  /(?:^|[\\/])\.netrc$/i,
];

export interface CliPaths {
  readonly homeDir: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly configFile: string;
  readonly tokenFile: string;
  readonly stateFile: string;
  readonly sentLogFile: string;
  readonly claudeQuotaFile: string;
  readonly antigravityQuotaFile: string;
  readonly codexSessionsDir: string;
  readonly codexSessionsDirs: ReadonlyArray<string>;
  readonly claudeConfigDir: string;
  readonly claudeProjectsDir: string;
  readonly claudeProjectsDirs: ReadonlyArray<string>;
  readonly claudeSettingsFile: string;
  readonly geminiHomeDir: string;
  readonly antigravityHomeDir: string;
  readonly antigravityBrainDir: string;
  readonly antigravityBrainDirs: ReadonlyArray<string>;
  readonly antigravityDbDirs: ReadonlyArray<string>;
  readonly antigravitySettingsFile: string;
}

export interface PathOverrides {
  readonly homeDir?: string;
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly codexHome?: string;
  readonly claudeConfigDir?: string;
  readonly geminiHome?: string;
  readonly antigravityHome?: string;
}

function firstDefined(a: string | undefined, b: string | undefined, fallback: string): string {
  if (a !== undefined && a.length > 0) return a;
  if (b !== undefined && b.length > 0) return b;
  return fallback;
}

function dedupePaths(candidates: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const dir of candidates) {
    const normalized = path.resolve(dir);
    let canonical = normalized;
    try {
      canonical = realpathSync(normalized);
    } catch {
      // Directory may not exist yet; keep lexical resolution.
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(normalized);
  }
  return out;
}

/**
 * Auto-discover claude-swap multi-account project folders without reading credentials
 * or private swap metadata (matches CodexBar's ClaudeConfigPaths slot layout).
 */
function discoverClaudeSwapProjectDirs(homeDir: string, xdgData: string): ReadonlyArray<string> {
  const roots = [
    path.join(homeDir, ".claude-swap-backup", "sessions"),
    path.join(xdgData, "claude-swap", "sessions"),
  ];
  const found: Array<string> = [];
  for (const root of roots) {
    let entries: Array<string>;
    try {
      entries = readdirSync(root).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith(".") || !/^[1-9]\d*-/.test(entry)) continue;
      const proj = path.join(root, entry, "projects");
      try {
        if (statSync(proj).isDirectory()) found.push(proj);
      } catch {
        // Ignore slot without projects directory.
      }
    }
  }
  return found;
}

export function resolveCliPaths(overrides?: PathOverrides): CliPaths {
  const homeDir = firstDefined(overrides?.homeDir, process.env["HOME"], homedir());
  const xdgConfig = firstDefined(process.env["XDG_CONFIG_HOME"], undefined, path.join(homeDir, ".config"));
  const xdgData = firstDefined(process.env["XDG_DATA_HOME"], undefined, path.join(homeDir, ".local", "share"));

  const configDir = firstDefined(
    overrides?.configDir,
    process.env["QUOTANERF_CONFIG_DIR"],
    path.join(xdgConfig, "quotanerf"),
  );
  const dataDir = firstDefined(
    overrides?.dataDir,
    process.env["QUOTANERF_DATA_DIR"],
    path.join(xdgData, "quotanerf"),
  );
  const codexHome = firstDefined(overrides?.codexHome, process.env["CODEX_HOME"], path.join(homeDir, ".codex"));
  const explicitClaudeDir =
    overrides?.claudeConfigDir ??
    (process.env["CLAUDE_CONFIG_DIR"] !== undefined && process.env["CLAUDE_CONFIG_DIR"].trim().length > 0
      ? process.env["CLAUDE_CONFIG_DIR"].trim()
      : undefined);
  const classicClaude = path.join(homeDir, ".claude");
  const xdgClaude = path.join(xdgConfig, "claude");
  const claudeConfigDir = explicitClaudeDir ??
    (existsSync(path.join(xdgClaude, "projects")) && !existsSync(path.join(classicClaude, "projects"))
      ? xdgClaude
      : classicClaude);
  const claudeProjectsDir = path.join(claudeConfigDir, "projects");

  const claudeProjectsDirs =
    explicitClaudeDir !== undefined
      ? dedupePaths([claudeProjectsDir])
      : dedupePaths([
          path.join(xdgClaude, "projects"),
          path.join(classicClaude, "projects"),
          ...discoverClaudeSwapProjectDirs(homeDir, xdgData),
        ]);

  const geminiHomeDir = firstDefined(
    overrides?.geminiHome,
    process.env["GEMINI_CLI_HOME"],
    path.join(homeDir, ".gemini"),
  );
  const antigravityHomeDir = firstDefined(
    overrides?.antigravityHome,
    process.env["AGY_HOME"],
    path.join(geminiHomeDir, "antigravity-cli"),
  );
  const antigravityBrainDir = path.join(antigravityHomeDir, "brain");
  const antigravityBrainDirs = dedupePaths([
    antigravityBrainDir,
    path.join(geminiHomeDir, "antigravity", "brain"),
  ]);
  const antigravityDbDirs = dedupePaths([
    path.join(antigravityHomeDir, "conversations"),
    path.join(geminiHomeDir, "antigravity", "conversations"),
    path.join(geminiHomeDir, "antigravity-acp", "conversations"),
  ]);
  const codexSessionsDir = path.join(codexHome, "sessions");
  const codexSessionsDirs = dedupePaths([
    codexSessionsDir,
    path.join(codexHome, "archived_sessions"),
  ]);

  return {
    homeDir,
    configDir,
    dataDir,
    configFile: path.join(configDir, "config.json"),
    tokenFile: path.join(configDir, "contributor.token"),
    stateFile: path.join(dataDir, "state.json"),
    sentLogFile: path.join(dataDir, "sent-log.jsonl"),
    claudeQuotaFile: path.join(dataDir, "quota-claude.jsonl"),
    antigravityQuotaFile: path.join(dataDir, "quota-antigravity.jsonl"),
    codexSessionsDir,
    codexSessionsDirs,
    claudeConfigDir,
    claudeProjectsDir,
    claudeProjectsDirs,
    claudeSettingsFile: path.join(claudeConfigDir, "settings.json"),
    geminiHomeDir,
    antigravityHomeDir,
    antigravityBrainDir,
    antigravityBrainDirs,
    antigravityDbDirs,
    antigravitySettingsFile: path.join(antigravityHomeDir, "settings.json"),
  };
}

function checkForbiddenPath(candidate: string): void {
  for (const pattern of FORBIDDEN_CREDENTIAL_PATTERNS) {
    if (pattern.test(candidate)) {
      throw new Error(`Privacy violation blocked: QuotaNerf never opens credential file ${candidate}`);
    }
  }
}

/**
 * Resolve symlinks on the target path (including dangling symlinks and symlinked
 * parent directories) so a symlink like settings.json -> .credentials.json is rejected.
 */
function resolveRealTargets(normalized: string): ReadonlyArray<string> {
  const targets: Array<string> = [normalized];

  // If the leaf itself is a symlink (even a dangling one), inspect its resolved link target.
  try {
    const lst = lstatSync(normalized);
    if (lst.isSymbolicLink()) {
      const linkTarget = readlinkSync(normalized);
      targets.push(path.resolve(path.dirname(normalized), linkTarget));
    }
  } catch {
    // Path does not exist yet; parent resolution below still inspects symlinked parents.
  }

  // Walk up until an existing ancestor is found and resolve it through realpathSync.
  const trailingSegments: Array<string> = [];
  let cursor = normalized;
  for (let depth = 0; depth < 32; depth++) {
    try {
      const resolvedAncestor = realpathSync(cursor);
      const rejoined =
        trailingSegments.length > 0
          ? path.join(resolvedAncestor, ...[...trailingSegments].reverse())
          : resolvedAncestor;
      targets.push(rejoined);
      break;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }

  return targets;
}

export function assertPathNotCredential(filePath: string): void {
  const normalized = path.resolve(filePath);
  for (const candidate of resolveRealTargets(normalized)) {
    checkForbiddenPath(candidate);
  }
}
