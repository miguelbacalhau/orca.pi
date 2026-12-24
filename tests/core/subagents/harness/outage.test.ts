import { describe, expect, it } from "vitest";
import {
  createClaudeOutage,
  piOutage,
} from "../../../../src/core/subagents/harness/outage.ts";

describe("an outage as pi tells it", () => {
  it.each([
    // What builds really recorded.
    "Codex SSE response headers timed out after 20000ms",
    "terminated: read ECONNRESET",
    "WebSocket error",
    "WebSocket closed 1006",
    "WebSocket connect timeout after 15000ms",
    "fetch failed: getaddrinfo ENOTFOUND chatgpt.com",
    "Connection error.: connect ECONNREFUSED 127.0.0.1:8080",
    "fetch failed: connect ENETUNREACH 1.2.3.4:443",
    "terminated",
    "Request timed out.",
    "overloaded",
    "429: Too Many Requests",
    "429 Rate limit reached for gpt-5 on tokens per min (TPM): Limit 30000, Used 29000. Please try again in 6s.",
    '529 {"type":"error","error":{"type":"overloaded_error"}}',
    "503 status code (no body)",
    "503: upstream connect error at the load balancer",
    "OpenAI API error (502): <html>Bad gateway</html>",
    '{"error":{"code":503,"status":"UNAVAILABLE"}}',
    "You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.",
    "Server requested 90s retry delay (max: 60s)",
    // What pi knows to be over soon, by its code alone.
    "Codex error: websocket_connection_limit_reached",
    "Codex error: Responses websocket connection limit reached",
    "Codex error: server_error",
    "Codex error: subscription_sharing_usage_unavailable",
    // Google calls a short limit a quota too, and asks for a better tier.
    "429 Quota exceeded for metric requests per minute. Please retry in 12s.",
    "429 You exceeded your current quota. Quota: GenerateRequestsPerMinutePerProjectPerModel. Please upgrade your tier. Please retry in 12s.",
  ])("is certain: %s", (error) => {
    expect(piOutage(error)).toBe("certain");
  });

  it.each([
    "OAuth refresh failed for openai-codex",
    'Authentication failed for "x". Credentials may have expired or network is unavailable.',
    "429: You exceeded your current quota, please check your plan and billing details.",
    "429 You exceeded your current quota, please check your plan and billing details. See https://ai.google.dev/gemini-api/docs/rate-limits.",
    "429 Quota exceeded. Please retry in 12s.",
    "You have hit your ChatGPT usage limit (free plan).",
    "ResourceExhausted: try later",
    "fetch failed: self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)",
    "fetch failed: bad port",
    "429 status code (no body)",
    "429: something new",
  ])("is doubtful: %s", (error) => {
    expect(piOutage(error)).toBe("doubtful");
  });

  it.each([
    "You have hit your ChatGPT usage limit (plus plan). Try again in ~212 min.",
    "Server requested 7200s retry delay (max: 60s). 429 rate limit",
    "429: insufficient_quota: You exceeded your current quota, please check your plan and billing details.",
    "429 Please upgrade your tier gemini is not available on the Google AI Ultra plan. Choose another model.",
    "429 Please upgrade your tier",
    "429 Quota exceeded for metric: free_tier_requests, limit: 0, model: gemini",
    "429 You've reached your monthly Google AI Ultra allowance. Please retry in 30s.",
    "429 Quota: GenerateRequestsPerDayPerProjectPerModel. Please retry in 12s.",
    "429 Rate limit reached for gpt-5 on tokens per min (TPM): Limit 0, Requested 4500",
    "429: out of budget",
    "429: billing hard limit reached",
    '429: {"error":{"code":"1308","message":"Usage limit reached for 5 hour"}}',
    "429: subscription_sharing_usage_limit_exceeded",
    "429 Request too large for gpt-5 on tokens per min (TPM): Limit 30000, Requested 45000.",
    "429 Rate limit reached for requests per day (RPD)",
    "401: invalid api key",
    "Token refresh failed with status 400: invalid_grant",
    "404: The model `gpt-9` does not exist",
    // A status decides, whatever the words after it are.
    "400: timeout must be under 600, connection closed",
    '400 {"error":{"message":"max_tokens: 500 is too low"}}',
    "prompt is too long: 213462 tokens > 200000 maximum",
    "Codex stream ended without a stop reason",
    "Provider returned an empty response",
    "Request error",
    "something new",
  ])("is not %s", (error) => {
    expect(piOutage(error)).toBeUndefined();
  });
});

describe("an outage as Claude Code tells it", () => {
  const reply = (error?: string) => ({
    ...{ type: "assistant", parent_tool_use_id: null, message: {} },
    ...(error === undefined ? {} : { error }),
  });
  const retry = (error_status: number | null) => ({
    ...{ type: "system", subtype: "api_retry", error: "unknown" },
    error_status,
  });
  const limit = (status: string, minutes?: number) => ({
    type: "rate_limit_event",
    rate_limit_info: {
      status,
      ...(minutes === undefined
        ? {}
        : { resetsAt: Math.round(Date.now() / 1000) + minutes * 60 }),
    },
  });
  const result = (extra: object = {}) => ({
    ...{ type: "result", subtype: "success", is_error: true },
    ...extra,
  });
  const told = (messages: object[], ended: Record<string, unknown>) => {
    const outage = createClaudeOutage();
    for (const message of messages) outage.message(message);
    return outage.of(ended);
  };

  it.each<[string, object[], object]>([
    ["overloaded", [reply("overloaded")], result({ api_error_status: 529 })],
    ["a server error", [reply("server_error")], result()],
    ["a 5xx without a name", [], result({ api_error_status: 502 })],
    ["no response at all", [retry(null), reply("unknown")], result()],
    [
      "a rate limit of an account within its usage limit",
      [limit("allowed"), reply("rate_limit")],
      result({ api_error_status: 429 }),
    ],
    [
      "a usage limit that lifts soon",
      [limit("rejected", 10), reply("rate_limit")],
      result({ api_error_status: 429 }),
    ],
    [
      "a rate limit after a usage limit that was lifted",
      [limit("rejected", 300), limit("allowed", 300), reply("rate_limit")],
      result(),
    ],
  ])("is certain: %s", (_name, messages, ended) => {
    expect(told(messages, { ...ended })).toBe("certain");
  });

  it.each<[string, object[], object]>([
    ["a rate limit nobody explained", [reply("rate_limit")], result()],
    ["a 429 without a name", [], result({ api_error_status: 429 })],
    [
      "a usage limit without a reset",
      [limit("rejected"), reply("rate_limit")],
      result({ api_error_status: 429 }),
    ],
    [
      "a usage limit that should have lifted",
      [limit("rejected", -5), reply("rate_limit")],
      result({ api_error_status: 429 }),
    ],
  ])("is doubtful: %s", (_name, messages, ended) => {
    expect(told(messages, { ...ended })).toBe("doubtful");
  });

  it("forgets how a turn failed once the next one is sent, but not the usage limit", () => {
    const outage = createClaudeOutage();
    const crash = result({ subtype: "error_during_execution" });
    for (const met of [reply("overloaded"), retry(null)]) {
      outage.message(met);
      expect(outage.of(crash)).toBe("certain");
      outage.turn();
      expect(outage.of(crash)).toBeUndefined();
    }
    outage.message(limit("rejected", 180));
    outage.turn();
    outage.message(reply("rate_limit"));
    expect(outage.of(result())).toBeUndefined();
  });

  it.each<[string, object[], object]>([
    [
      "a usage limit that lifts in hours",
      [limit("rejected", 180), reply("rate_limit")],
      result({ api_error_status: 429 }),
    ],
    ["a refused login", [reply("authentication_failed")], result()],
    ["billing", [reply("billing_error")], result({ api_error_status: 429 })],
    ["an unknown model", [retry(null), reply("model_not_found")], result()],
    ["a bad request", [reply("unknown")], result({ api_error_status: 400 })],
    ["a failure nobody names", [reply("unknown")], result()],
    [
      "an error after a retry that went through",
      [retry(null), reply(), reply("unknown")],
      result(),
    ],
    [
      "no valid answer",
      [reply("overloaded")],
      result({ subtype: "error_max_structured_output_retries" }),
    ],
  ])("is not %s", (_name, messages, ended) => {
    expect(told(messages, { ...ended })).toBeUndefined();
  });
});
