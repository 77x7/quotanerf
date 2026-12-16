import type { TelemetryPayload } from "./schemas.ts";

const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Deterministic key-ordered JSON serializer for TelemetryPayload so retry
 * receipts remain identical regardless of JS property insertion order.
 */
export function serializeCanonicalTelemetryPayload(payload: TelemetryPayload): string {
  const base: TelemetryPayload = {
    schema_version: payload.schema_version,
    provider: payload.provider,
    plan_tier: payload.plan_tier,
    model: payload.model,
    reasoning_effort: payload.reasoning_effort,
    cli_version: payload.cli_version,
    window_type: payload.window_type,
    window_resets_at_bucket: payload.window_resets_at_bucket,
    bucket_utc: payload.bucket_utc,
    start_ts: payload.start_ts,
    end_ts: payload.end_ts,
    machine_id: payload.machine_id,
    delta_pct: payload.delta_pct,
    delta_input_tokens: payload.delta_input_tokens,
    delta_cached_tokens: payload.delta_cached_tokens,
    delta_output_tokens: payload.delta_output_tokens,
    delta_reasoning_tokens: payload.delta_reasoning_tokens,
    turns: payload.turns,
  };
  const canonical: TelemetryPayload =
    payload.delta_cache_write_tokens !== undefined
      ? { ...base, delta_cache_write_tokens: payload.delta_cache_write_tokens }
      : base;
  return JSON.stringify(canonical);
}
