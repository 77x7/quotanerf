import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import {
  canonicalCanaryMessage,
  ContributorProfileResponse,
  DashboardSummaryResponse,
  GitHubDevicePollResponse,
  GitHubDeviceStartResponse,
  HeatmapResponse,
  IngestResponse,
  InviteCreateResponse,
  InviteRedeemResponse,
  MethodologyResponse,
  signCanaryMessage,
  SnapshotMetadata,
  TimeseriesResponse,
  type TelemetryPayload,
} from "@quotanerf/shared";
import {
  ApiSecrets,
  createSqliteBurstStore,
  getTimeseries,
  handleApiRequest,
  httpAlertWebhookLayer,
  liveGitHubAuthLayer,
  memoryCacheLayer,
  memorySnapshotLayer,
  runHourlyAggregation,
  runNightlySnapshotExport,
  seedLocalDatabase,
} from "../src/index.ts";

const activeServers: Array<Server> = [];
const tempDirs: Array<string> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

interface FakeGitHubState {
  accountCreatedAt: string;
  userId: number;
}

function extractPort(server: Server): number {
  const parsed = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(server.address());
  return Option.isSome(parsed) ? parsed.value.port : 0;
}

async function decodeResponse<S extends Schema.Top & { readonly DecodingServices: never }>(
  res: Response,
  schema: S,
): Promise<S["Type"]> {
  const text = await res.text();
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text);
}

async function startLocalGitHubOAuthServer(state: FakeGitHubState): Promise<string> {
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "POST" && url === "/login/device/code") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          device_code: "dev_code_123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
      );
      return;
    }
    if (req.method === "POST" && url === "/login/oauth/access_token") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "gho_test_token_xyz" }));
      return;
    }
    if (req.method === "GET" && url === "/user") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: state.userId, created_at: state.accountCreatedAt }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  activeServers.push(server);
  return `http://127.0.0.1:${extractPort(server)}`;
}

function makeBurstPayload(overrides?: Partial<TelemetryPayload>): TelemetryPayload {
  return {
    schema_version: 1,
    provider: "codex",
    plan_tier: "pro_200",
    model: "gpt-5.3-codex",
    reasoning_effort: "high",
    cli_version: "0.173.0",
    window_type: "5h",
    window_resets_at_bucket: "2026-12-15T19:00:00Z",
    bucket_utc: "2026-12-15T14:00:00Z",
    start_ts: "2026-12-15T14:05:00Z",
    end_ts: "2026-12-15T14:25:00Z",
    machine_id: "11111111-1111-4111-8111-111111111111",
    delta_pct: 6.5,
    delta_input_tokens: 120_000,
    delta_cached_tokens: 980_000,
    delta_output_tokens: 14_000,
    delta_reasoning_tokens: 8_500,
    turns: 12,
    ...overrides,
  };
}

const SnapshotsListSchema = Schema.Struct({
  snapshots: Schema.Array(SnapshotMetadata),
});



describe("QuotaNerf API end-to-end against real SQLite D1 schema", () => {
  it("enforces GitHub account age >= 30d, Sybil 1-vote/hr cap, overlap filtering, strict allowlist, and signed canary ingestion", async () => {
    const ghState: FakeGitHubState = {
      accountCreatedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
      userId: 99001,
    };
    const ghBase = await startLocalGitHubOAuthServer(ghState);
    const sqlite = createSqliteBurstStore(":memory:");

    try {
      const secretsLayer = Layer.succeed(ApiSecrets, {
        githubTokenSalt: "unit-test-salt",
        canarySigningSecret: "unit-test-canary-secret",
        adminApiSecret: "unit-test-admin-secret-1234",
        minGitHubAccountAgeDays: 30,
      });
      const appLayer = Layer.mergeAll(
        sqlite.layer,
        memoryCacheLayer(),
        memorySnapshotLayer(),
        httpAlertWebhookLayer(undefined),
        secretsLayer,
        liveGitHubAuthLayer({
          clientId: "test-gh-client",
          oauthBase: ghBase,
          apiBase: ghBase,
        }).pipe(Layer.provide(Layer.mergeAll(sqlite.layer, secretsLayer))),
      );

      const call = (req: Request) => Effect.runPromise(handleApiRequest(req).pipe(Effect.provide(appLayer)));

      // 1. Device flow start
      const startRes = await call(new Request("http://local/api/v1/auth/github/device", { method: "POST" }));
      expect(startRes.status).toBe(200);
      const startJson = await decodeResponse(startRes, GitHubDeviceStartResponse);
      expect(startJson.user_code).toBe("ABCD-EFGH");

      // 2. Young GitHub account (5d old) is denied for Sybil protection
      const youngRes = await call(
        new Request("http://local/api/v1/auth/github/poll", {
          method: "POST",
          body: JSON.stringify({ device_code: startJson.device_code }),
        }),
      );
      const youngJson = await decodeResponse(youngRes, GitHubDevicePollResponse);
      expect(youngJson.status).toBe("denied");
      expect(youngJson.contributor_token).toBeUndefined();

      // 3. Aged GitHub account (400d old) receives opaque contributor token; DB stores only salted hash
      ghState.accountCreatedAt = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
      const agedRes = await call(
        new Request("http://local/api/v1/auth/github/poll", {
          method: "POST",
          body: JSON.stringify({ device_code: startJson.device_code }),
        }),
      );
      const agedJson = await decodeResponse(agedRes, GitHubDevicePollResponse);
      expect(agedJson.status).toBe("authorized");
      expect(agedJson.contributor_token).toMatch(/^qn_/);
      const token = agedJson.contributor_token ?? "";

      // Verify raw GitHub numeric userId and plaintext token are never persisted in SQLite
      const dbContribRows = sqlite.db.prepare("SELECT * FROM contributors").all();
      expect(JSON.stringify(dbContribRows)).not.toContain("99001");
      expect(JSON.stringify(dbContribRows)).not.toContain(token);

      // 4. Reject excess keys (prompt/hostname) at /api/v1/ingest with HTTP 400
      const taintedRes = await call(
        new Request("http://local/api/v1/ingest", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            bursts: [{ ...makeBurstPayload(), prompt: "secret prompt", hostname: "macbook" }],
          }),
        }),
      );
      expect(taintedRes.status).toBe(400);

      // 5. Submit valid burst + duplicate same-hour Sybil vote + cross-machine overlap + zero-token diagnostic
      const ingestRes = await call(
        new Request("http://local/api/v1/ingest", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            bursts: [
              makeBurstPayload(),
              makeBurstPayload({
                start_ts: "2026-12-15T14:30:00Z",
                end_ts: "2026-12-15T14:45:00Z",
              }),
              makeBurstPayload({
                machine_id: "22222222-2222-4222-8222-222222222222",
                start_ts: "2026-12-15T14:10:00Z",
                end_ts: "2026-12-15T14:20:00Z",
              }),
              makeBurstPayload({
                bucket_utc: "2026-12-15T15:00:00Z",
                start_ts: "2026-12-15T15:05:00Z",
                end_ts: "2026-12-15T15:10:00Z",
                delta_pct: 5.0,
                delta_input_tokens: 0,
                delta_cached_tokens: 0,
                delta_output_tokens: 0,
                delta_reasoning_tokens: 0,
                turns: 0,
              }),
            ],
          }),
        }),
      );
      expect(ingestRes.status).toBe(200);
      const ingestJson = await decodeResponse(ingestRes, IngestResponse);
      expect(ingestJson.accepted).toBe(1);
      expect(ingestJson.diagnostics).toBe(1);
      expect(ingestJson.excluded).toBe(2);
      expect(ingestJson.outcomes[1]?.reason).toContain("Sybil cap");
      expect(ingestJson.outcomes[2]?.status).toBe("overlap_excluded");
      expect(ingestJson.outcomes[3]?.status).toBe("web_bleed_diagnostic");

      // 6. Signed Canary ingestion (rejects invalid signature, accepts valid HMAC-SHA256)
      const nowIso = new Date().toISOString().replace(".000Z", "Z");
      const canaryPayload = makeBurstPayload({
        bucket_utc: nowIso.slice(0, 13) + ":00:00Z",
        start_ts: nowIso,
        end_ts: nowIso,
      });
      const nonce = "abcdef0123456789abcdef0123456789";
      const msg = canonicalCanaryMessage(
        nowIso,
        nonce,
        "deterministic-ts-refactor-v1",
        "cold",
        canaryPayload,
      );
      const validSig = await signCanaryMessage("unit-test-canary-secret", msg);

      const badCanary = await call(
        new Request("http://local/api/v1/canary/ingest", {
          method: "POST",
          body: JSON.stringify({
            payload: canaryPayload,
            prompt_id: "deterministic-ts-refactor-v1",
            cache_state: "cold",
            signed_at: nowIso,
            nonce,
            signature: "0".repeat(64),
          }),
        }),
      );
      expect(badCanary.status).toBe(403);

      const goodCanary = await call(
        new Request("http://local/api/v1/canary/ingest", {
          method: "POST",
          body: JSON.stringify({
            payload: canaryPayload,
            prompt_id: "deterministic-ts-refactor-v1",
            cache_state: "cold",
            signed_at: nowIso,
            nonce,
            signature: validSig,
          }),
        }),
      );
      expect(goodCanary.status).toBe(200);
      const goodCanaryJson = await decodeResponse(goodCanary, IngestResponse);
      expect(goodCanaryJson.accepted).toBe(1);

      // Replaying the same signed Canary nonce must be rejected with HTTP 403
      const replayedCanary = await call(
        new Request("http://local/api/v1/canary/ingest", {
          method: "POST",
          body: JSON.stringify({
            payload: canaryPayload,
            prompt_id: "deterministic-ts-refactor-v1",
            cache_state: "cold",
            signed_at: nowIso,
            nonce,
            signature: validSig,
          }),
        }),
      );
      expect(replayedCanary.status).toBe(403);

      // Signed Canary payload with delta_cache_write_tokens must verify cleanly after Schema decode
      const cwPayload = makeBurstPayload({
        provider: "claude",
        plan_tier: "claude_max_200",
        model: "claude-sonnet-4-6",
        bucket_utc: nowIso.slice(0, 13) + ":00:00Z",
        start_ts: nowIso,
        end_ts: nowIso,
        delta_cache_write_tokens: 12_500,
      });
      const cwNonce = "fedcba9876543210fedcba9876543210";
      const cwSig = await signCanaryMessage(
        "unit-test-canary-secret",
        canonicalCanaryMessage(nowIso, cwNonce, "deterministic-ts-refactor-v1", "warm", cwPayload),
      );
      const cwCanaryRes = await call(
        new Request("http://local/api/v1/canary/ingest", {
          method: "POST",
          body: JSON.stringify({
            payload: cwPayload,
            prompt_id: "deterministic-ts-refactor-v1",
            cache_state: "warm",
            signed_at: nowIso,
            nonce: cwNonce,
            signature: cwSig,
          }),
        }),
      );
      expect(cwCanaryRes.status).toBe(200);

      // Multi-machine contributor auth: authorizing a second device preserves the first device token
      const secondDeviceRes = await call(
        new Request("http://local/api/v1/auth/github/poll", {
          method: "POST",
          body: JSON.stringify({ device_code: startJson.device_code }),
        }),
      );
      const secondDeviceJson = await decodeResponse(secondDeviceRes, GitHubDevicePollResponse);
      expect(secondDeviceJson.status).toBe("authorized");
      const token2 = secondDeviceJson.contributor_token ?? "";
      expect(token2).not.toBe(token);

      // Both tokens remain valid and share the same contributor identity (concurrent same-hour cap = 1 accepted)
      const [concA, concB] = await Promise.all([
        call(
          new Request("http://local/api/v1/ingest", {
            method: "POST",
            headers: { authorization: "Bearer " + token },
            body: JSON.stringify({
              bursts: [
                makeBurstPayload({
                  bucket_utc: "2026-12-15T17:00:00Z",
                  start_ts: "2026-12-15T17:05:00Z",
                  end_ts: "2026-12-15T17:20:00Z",
                }),
              ],
            }),
          }),
        ),
        call(
          new Request("http://local/api/v1/ingest", {
            method: "POST",
            headers: { authorization: "Bearer " + token2 },
            body: JSON.stringify({
              bursts: [
                makeBurstPayload({
                  machine_id: "33333333-3333-4333-8333-333333333333",
                  bucket_utc: "2026-12-15T17:00:00Z",
                  start_ts: "2026-12-15T17:25:00Z",
                  end_ts: "2026-12-15T17:40:00Z",
                }),
              ],
            }),
          }),
        ),
      ]);
      expect(concA.status).toBe(200);
      expect(concB.status).toBe(200);
      const concJsonA = await decodeResponse(concA, IngestResponse);
      const concJsonB = await decodeResponse(concB, IngestResponse);
      expect(concJsonA.accepted + concJsonB.accepted).toBe(1);

      // Forged bucket_utc that does not match end_ts UTC hour is excluded
      const forgedBucketRes = await call(
        new Request("http://local/api/v1/ingest", {
          method: "POST",
          headers: { authorization: "Bearer " + token },
          body: JSON.stringify({
            bursts: [
              makeBurstPayload({
                bucket_utc: "2026-12-15T18:00:00Z",
                start_ts: "2026-12-15T17:45:00Z",
                end_ts: "2026-12-15T17:55:00Z",
              }),
            ],
          }),
        }),
      );
      const forgedJson = await decodeResponse(forgedBucketRes, IngestResponse);
      expect(forgedJson.accepted).toBe(0);
      expect(forgedJson.excluded).toBe(1);

      // One-time trusted contributor invite lifecycle (mint -> redeem -> atomic single-use burn)
      const unauthMint = await call(
        new Request("http://local/api/v1/admin/invites", { method: "POST", body: "{}" }),
      );
      expect(unauthMint.status).toBe(401);

      const badAdminMint = await call(
        new Request("http://local/api/v1/admin/invites", {
          method: "POST",
          headers: { authorization: "Bearer wrong-admin-secret" },
          body: "{}",
        }),
      );
      expect(badAdminMint.status).toBe(403);

      const mint1 = await call(
        new Request("http://local/api/v1/admin/invites", {
          method: "POST",
          headers: { authorization: "Bearer unit-test-admin-secret-1234" },
          body: JSON.stringify({ expires_in_hours: 24 }),
        }),
      );
      expect(mint1.status).toBe(200);
      const invite1 = await decodeResponse(mint1, InviteCreateResponse);
      expect(invite1.invite_code).toMatch(/^qn_inv_[a-f0-9]{48}$/);

      // Plaintext invite code is never persisted in SQLite
      const inviteRows = sqlite.db.prepare("SELECT * FROM trust_invites").all();
      expect(JSON.stringify(inviteRows)).not.toContain(invite1.invite_code);

      // Contributor starts in community tier
      const meBefore = await call(
        new Request("http://local/api/v1/auth/me", {
          headers: { authorization: "Bearer " + token },
        }),
      );
      expect((await decodeResponse(meBefore, ContributorProfileResponse)).trust_tier).toBe("community");

      // A failed promotion must leave the same invite available for retry.
      sqlite.db.exec(`CREATE TRIGGER reject_promotion BEFORE UPDATE OF trust_tier ON contributors
        BEGIN SELECT RAISE(ABORT, 'promotion failed'); END`);
      const failed = await call(
        new Request("http://local/api/v1/auth/invite/redeem", {
          method: "POST",
          headers: { authorization: "Bearer " + token },
          body: JSON.stringify({ invite_code: invite1.invite_code }),
        }),
      );
      expect(failed.status).toBe(500);
      sqlite.db.exec("DROP TRIGGER reject_promotion");
      expect(sqlite.db.prepare("SELECT redeemed_at FROM trust_invites").get()?.redeemed_at).toBeNull();

      // Redeem invite1 -> promoted to trusted
      const redeem1 = await call(
        new Request("http://local/api/v1/auth/invite/redeem", {
          method: "POST",
          headers: { authorization: "Bearer " + token },
          body: JSON.stringify({ invite_code: invite1.invite_code }),
        }),
      );
      expect(redeem1.status).toBe(200);
      expect(await decodeResponse(redeem1, InviteRedeemResponse)).toEqual({
        status: "trusted",
        trust_tier: "trusted",
      });

      const meAfter = await call(
        new Request("http://local/api/v1/auth/me", {
          headers: { authorization: "Bearer " + token },
        }),
      );
      expect((await decodeResponse(meAfter, ContributorProfileResponse)).trust_tier).toBe("trusted");

      // Authorize a second distinct GitHub user (userId 99002) and verify single-use burn rejects reuse of invite1
      ghState.userId = 99002;
      const otherUserRes = await call(
        new Request("http://local/api/v1/auth/github/poll", {
          method: "POST",
          body: JSON.stringify({ device_code: startJson.device_code }),
        }),
      );
      const otherToken = (await decodeResponse(otherUserRes, GitHubDevicePollResponse)).contributor_token ?? "";

      const replayInvite1 = await call(
        new Request("http://local/api/v1/auth/invite/redeem", {
          method: "POST",
          headers: { authorization: "Bearer " + otherToken },
          body: JSON.stringify({ invite_code: invite1.invite_code }),
        }),
      );
      expect(replayInvite1.status).toBe(403);

      // Already-trusted contributor attempting to redeem invite2 must NOT burn invite2 for another user
      const mint2 = await call(
        new Request("http://local/api/v1/admin/invites", {
          method: "POST",
          headers: { authorization: "Bearer unit-test-admin-secret-1234" },
          body: "{}",
        }),
      );
      const invite2 = await decodeResponse(mint2, InviteCreateResponse);
      const alreadyTrustedRedeem = await call(
        new Request("http://local/api/v1/auth/invite/redeem", {
          method: "POST",
          headers: { authorization: "Bearer " + token },
          body: JSON.stringify({ invite_code: invite2.invite_code }),
        }),
      );
      expect(alreadyTrustedRedeem.status).toBe(200);
      expect((await decodeResponse(alreadyTrustedRedeem, InviteRedeemResponse)).status).toBe("already_trusted");

      const otherUserRedeem2 = await call(
        new Request("http://local/api/v1/auth/invite/redeem", {
          method: "POST",
          headers: { authorization: "Bearer " + otherToken },
          body: JSON.stringify({ invite_code: invite2.invite_code }),
        }),
      );
      expect(otherUserRedeem2.status).toBe(200);
      expect((await decodeResponse(otherUserRedeem2, InviteRedeemResponse)).status).toBe("trusted");

      // 7. Verify HTTP 308 redirect preservation across a real local redirect server
      const targetServer = createServer(async (req, res) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        const headers = new Headers();
        if (req.headers.authorization !== undefined) headers.set("authorization", req.headers.authorization);
        const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
        });
        const webRes = await call(webReq);
        res.statusCode = webRes.status;
        res.setHeader("content-type", "application/json");
        res.end(await webRes.text());
      });
      await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", () => resolve()));
      activeServers.push(targetServer);
      const targetBase = `http://127.0.0.1:${extractPort(targetServer)}`;

      const redirectServer = createServer((req, res) => {
        res.statusCode = 308;
        res.setHeader("location", `${targetBase}${req.url ?? "/"}`);
        res.end();
      });
      await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", () => resolve()));
      activeServers.push(redirectServer);
      const redirectBase = `http://127.0.0.1:${extractPort(redirectServer)}`;

      const tmp = await mkdtemp(path.join(tmpdir(), "qn-308-"));
      tempDirs.push(tmp);
      const { uploadBursts } = await import("../../../packages/cli/src/client.ts");
      const redirectedIngest = await Effect.runPromise(
        uploadBursts({
          apiBaseUrl: redirectBase,
          contributorToken: token,
          payloads: [
            makeBurstPayload({
              bucket_utc: "2026-12-15T16:00:00Z",
              start_ts: "2026-12-15T16:05:00Z",
              end_ts: "2026-12-15T16:20:00Z",
            }),
          ],
          sentLogFile: path.join(tmp, "sent-log.jsonl"),
        }),
      );
      expect(redirectedIngest.accepted).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it("runs full hourly Cron aggregation, detects canary-confirmed silent nerf, and exports anonymized R2 JSON/CSV snapshots", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    try {
      const secretsLayer = Layer.succeed(ApiSecrets, {
        githubTokenSalt: "salt",
        canarySigningSecret: "secret",
        minGitHubAccountAgeDays: 30,
      });
      const appLayer = Layer.mergeAll(
        sqlite.layer,
        memoryCacheLayer(),
        memorySnapshotLayer(),
        httpAlertWebhookLayer(undefined),
        secretsLayer,
        liveGitHubAuthLayer({ clientId: undefined }).pipe(
          Layer.provide(Layer.mergeAll(sqlite.layer, secretsLayer)),
        ),
      );

      const nowIso = "2026-12-15T16:00:00Z";
      const seeded = await Effect.runPromise(seedLocalDatabase(nowIso).pipe(Effect.provide(appLayer)));
      expect(seeded.burstsInserted).toBeGreaterThan(500);
      expect(seeded.snapshotsExported).toBe(5);

      const agg = await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      expect(agg.slicesProcessed).toBeGreaterThanOrEqual(6);
      expect(agg.alertsTriggered).toBeGreaterThanOrEqual(1);

      const call = (req: Request) => Effect.runPromise(handleApiRequest(req).pipe(Effect.provide(appLayer)));

      const sumRes = await call(new Request("http://local/api/v1/dashboard/summary"));
      expect(sumRes.status).toBe(200);
      const sumJson = await decodeResponse(sumRes, DashboardSummaryResponse);
      expect(sumJson.summaries.length).toBeGreaterThanOrEqual(6);
      const claudeAlert = sumJson.active_alerts.find(
        (a) => a.provider === "claude" && a.plan_tier === "claude_max_200",
      );
      expect(claudeAlert?.severity).toBe("canary_confirmed");

      const tsRes = await call(
        new Request(
          "http://local/api/v1/dashboard/timeseries?provider=claude&plan_tier=claude_max_200&window_type=5h&range=30d",
        ),
      );
      expect(tsRes.status).toBe(200);
      const tsJson = await decodeResponse(tsRes, TimeseriesResponse);
      expect(tsJson.points.length).toBeGreaterThan(20);
      expect(tsJson.beta_current).not.toBeNull();
      expect(tsJson.verbosity.length).toBeGreaterThan(0);

      // Uncached 90d cache-miss timeseries at the same timestamp must report identical 7d baseline and 6h current betas
      const ts90AtSameTime = await Effect.runPromise(
        getTimeseries({
          provider: "claude",
          planTier: "claude_max_200",
          windowType: "5h",
          range: "90d",
          nowIso,
        }).pipe(Effect.provide(appLayer)),
      );
      expect(ts90AtSameTime.beta_baseline_7d).toEqual(tsJson.beta_baseline_7d);
      expect(ts90AtSameTime.beta_current).toEqual(tsJson.beta_current);

      const ts90Res = await call(
        new Request(
          "http://local/api/v1/dashboard/timeseries?provider=claude&plan_tier=claude_max_200&window_type=5h&range=90d",
        ),
      );
      expect(ts90Res.status).toBe(200);

      const heatRes = await call(
        new Request(
          "http://local/api/v1/dashboard/heatmap?provider=codex&plan_tier=pro_200&window_type=5h",
        ),
      );
      expect(heatRes.status).toBe(200);
      const heatJson = await decodeResponse(heatRes, HeatmapResponse);
      expect(heatJson.cells).toHaveLength(168);
      expect(heatJson.peak_throttle_pct).toBeLessThan(-5);

      const snapMeta = await Effect.runPromise(
        runNightlySnapshotExport("2026-12-14", nowIso).pipe(Effect.provide(appLayer)),
      );
      expect(snapMeta.burst_count).toBeGreaterThan(0);

      const listRes = await call(new Request("http://local/api/v1/snapshots"));
      const listJson = await decodeResponse(listRes, SnapshotsListSchema);
      expect(listJson.snapshots.length).toBeGreaterThanOrEqual(5);

      const csvRes = await call(new Request("http://local/api/v1/snapshots/2026-12-14.csv"));
      expect(csvRes.status).toBe(200);
      const csvText = await csvRes.text();
      expect(csvText).toContain("bucket_utc,provider,plan_tier");
      expect(csvText).not.toContain("contrib_");
      expect(csvText).not.toContain("00000000-0000-4000");

      const jsonRes = await call(new Request("http://local/api/v1/snapshots/2026-12-14.json"));
      expect(jsonRes.status).toBe(200);
      const jsonText = await jsonRes.text();
      expect(jsonText).not.toContain("contributor_hash");
      expect(jsonText).not.toContain("machine_id");

      const methRes = await call(new Request("http://local/api/v1/methodology"));
      expect(methRes.status).toBe(200);
      const methJson = await decodeResponse(methRes, MethodologyResponse);
      expect(methJson.pricing_version).toBe("2026-12-15-frozen-v1");
      expect(methJson.quorum.community_min_contributors).toBe(25);
    } finally {
      sqlite.close();
    }
  });
});
