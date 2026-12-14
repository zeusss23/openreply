import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  keys: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  campaigns: { findFirst: vi.fn(), findMany: vi.fn() },
  context: vi.fn(), eval: vi.fn(), account: vi.fn(),
}));
vi.mock("@/lib/instagram-accounts", () => ({ getWorkspaceInstagramAccount: state.account }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "meta-token" }));
vi.mock("@/lib/db/client", () => ({ prisma: { serviceKey: state.keys, automation: state.campaigns } }));
vi.mock("@/lib/workspace-access", () => ({ getCurrentWorkspaceContext: state.context, canManageWorkspace: (role: string) => ["OWNER", "ADMIN"].includes(role) }));
vi.mock("ioredis", () => ({ default: class { status = "ready"; eval = state.eval; listenerCount() { return 1; } } }));

import { authenticateService, hashServiceToken, newServiceToken } from "../lib/integrations/auth";
import { checkOrigin, readJson } from "../lib/integrations/http";
import { getCampaign } from "../lib/integrations/campaigns";
import { callTool, listTools } from "../lib/integrations/mcp";
import { GET as listKeys, POST as createKey, DELETE as revokeKey } from "../app/api/integrations/keys/route";
import { POST as mcp } from "../app/api/mcp/route";
import { GET as rest } from "../app/api/v1/campaigns/route";
import { GET as audio } from "../app/api/v1/audio/route";
import { POST as uploadReel } from "../app/api/v1/reels/route";
import { POST as postReel } from "../app/api/v1/reels/publish/route";
import { GET as waitingVideo } from "../app/api/v1/reels/video/[name]/route";

const token = `orp_${"a".repeat(43)}`;
const key = { id: "key", workspaceId: "workspace", scopes: ["campaigns:read"], expiresAt: new Date("2099-01-01"), revokedAt: null };
const context = { workspaceId: "workspace", keyId: "key", scopes: ["campaigns:read"] };
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
const request = (body: unknown, extra = {}) => new Request("https://example.test/api/mcp", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("NEXTAUTH_URL", "https://example.test");
  state.keys.findUnique.mockResolvedValue(key);
  state.keys.update.mockResolvedValue(key);
  state.keys.create.mockImplementation(async ({ data }) => ({ id: "new", name: data.name, scopes: data.scopes, expiresAt: data.expiresAt }));
  state.keys.findMany.mockResolvedValue([]);
  state.keys.updateMany.mockResolvedValue({ count: 1 });
  state.context.mockResolvedValue({ workspaceId: "workspace", role: "ADMIN" });
  state.eval.mockReset().mockResolvedValue(1);
});

describe("service authentication", () => {
  it("generates random secrets and stores lookups by hash only", async () => {
    const a = newServiceToken();
    expect(a).toMatch(/^orp_[A-Za-z0-9_-]{43}$/);
    expect(newServiceToken()).not.toBe(a);
    expect(hashServiceToken(a)).toMatch(/^[a-f0-9]{64}$/);
    expect(await authenticateService(request({}))).toEqual(context);
    expect(state.keys.findUnique).toHaveBeenCalledWith({ where: { tokenHash: hashServiceToken(token) } });
  });
  it.each(["", "Bearer bad", `Bearer ${token} extra`])("rejects invalid header %s before DB", async authorization => {
    await expect(authenticateService(request({}, { authorization }))).rejects.toMatchObject({ status: 401 });
    expect(state.keys.findUnique).not.toHaveBeenCalled();
  });
  it.each([null, { ...key, revokedAt: new Date() }, { ...key, expiresAt: new Date(0) }])("rejects missing, expired or revoked keys", async value => {
    state.keys.findUnique.mockResolvedValue(value);
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 401 });
    expect(state.eval).not.toHaveBeenCalled();
  });
  it("bounds requests and fails closed without Redis", async () => {
    state.eval.mockResolvedValueOnce(121);
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 429 });
    state.eval.mockRejectedValueOnce(new Error("redis unavailable"));
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 503 });
    vi.stubEnv("REDIS_URL", "");
    await expect(authenticateService(request({}))).rejects.toMatchObject({ status: 503 });
  });
});

describe("key management", () => {
  it.each([30, 60, 90])("creates a %i-day key with safe one-time output", async days => {
    const before = Date.now();
    const response = await createKey(request({ name: "Reader", scopes: ["campaigns:read"], days }));
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const output = await response.json();
    expect(output.token).toMatch(/^orp_/);
    expect(output.key.tokenHash).toBeUndefined();
    const input = state.keys.create.mock.calls[0][0];
    expect(input.data.tokenHash).toBe(hashServiceToken(output.token));
    expect(input.data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + days * 86400000);
    expect(input.data.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + days * 86400000);
    expect(state.keys.update).not.toHaveBeenCalled();
  });
  it("defaults to 30 days", async () => {
    const before = Date.now();
    expect((await createKey(request({ name: "Reader", scopes: ["campaigns:read"] }))).status).toBe(201);
    expect(state.keys.create.mock.calls[0][0].data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * 86400000);
  });
  it.each([0, 91, 365, 1.5])("rejects lifetime %s", async days => {
    expect((await createKey(request({ name: "Reader", scopes: ["campaigns:read"], days }))).status).toBe(400);
    expect(state.keys.create).not.toHaveBeenCalled();
  });
  it.each([null, { workspaceId: "workspace", role: "MEMBER" }])("requires admin access for all management routes", async value => {
    state.context.mockResolvedValue(value);
    expect((await listKeys()).status).toBe(403);
    expect((await createKey(request({}))).status).toBe(403);
    expect((await revokeKey(new Request("https://example.test/api/integrations/keys?id=key"))).status).toBe(403);
  });
  it("rejects write scopes and foreign Origins", async () => {
    expect((await createKey(request({ name: "Reader", scopes: ["drafts:write"] }))).status).toBe(400);
    expect((await createKey(request({}, { origin: "https://evil.test" }))).status).toBe(403);
    expect(state.keys.create).not.toHaveBeenCalled();
  });
  it("lists safe workspace metadata and revokes only workspace keys", async () => {
    expect((await listKeys()).status).toBe(200);
    const selected = state.keys.findMany.mock.calls[0][0];
    expect(selected.where).toEqual({ workspaceId: "workspace" });
    expect(selected.select.tokenHash).toBeUndefined();
    expect((await revokeKey(new Request("https://example.test/api/integrations/keys?id=key"))).status).toBe(200);
    expect(state.keys.updateMany.mock.calls[0][0].where).toEqual({ id: "key", workspaceId: "workspace", revokedAt: null });
    state.keys.updateMany.mockResolvedValue({ count: 0 });
    expect((await revokeKey(new Request("https://example.test/api/integrations/keys?id=foreign"))).status).toBe(404);
  });
});

describe("read-only MCP and REST", () => {
  it("advertises only scoped read-only tools", async () => {
    expect(listTools({ ...context, scopes: [] })).toEqual([]);
    expect(listTools(context).map(tool => tool.name)).toEqual(["list_campaigns", "get_campaign", "get_campaign_stats", "get_post_stats", "get_competitor_posts"]);
    expect(listTools(context).every(tool => tool.annotations.readOnlyHint)).toBe(true);
    await expect(callTool(context, "create_draft", {})).rejects.toMatchObject({ status: 404 });
    await expect(callTool({ ...context, scopes: [] }, "get_campaign", { id: "test" })).rejects.toMatchObject({ status: 403 });
  });
  it("negotiates MCP, handles notifications and rejects unsupported methods", async () => {
    const response = await mcp(request({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } }));
    expect((await response.json()).result.protocolVersion).toBe("2025-11-25");
    expect((await mcp(request({ jsonrpc: "2.0", method: "notifications/initialized" }))).status).toBe(202);
    expect((await (await mcp(request({ jsonrpc: "2.0", id: 2, method: "unknown" }))).json()).error.code).toBe(-32601);
    expect((await mcp(request({ jsonrpc: "2.0", id: 3, method: "ping" }, { "mcp-protocol-version": "invalid" }))).status).toBe(400);
    expect((await mcp(request({}, { accept: "application/json" }))).status).toBe(406);
  });
  it("keeps REST and MCP details identical and non-cached", async () => {
    state.campaigns.findFirst.mockResolvedValue({ id: "campaign", trackedLinks: [{ destinationUrl: "https://example.test/primary", label: "Primary", position: 0 }] });
    const restResponse = await rest(new Request("https://example.test/api/v1/campaigns?id=campaign", { headers }));
    const expected = (await restResponse.json()).data;
    const mcpResponse = await mcp(request({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_campaign", arguments: { id: "campaign" } } }));
    expect(JSON.parse((await mcpResponse.json()).result.content[0].text)).toEqual(expected);
    expect(restResponse.headers.get("cache-control")).toBe("no-store");
    expect(mcpResponse.headers.get("cache-control")).toBe("no-store");
    const selection = state.campaigns.findFirst.mock.calls[0][0];
    expect(selection.where).toEqual({ id: "campaign", workspaceId: "workspace" });
    expect(selection.select.trackedLinks.where).toEqual({ workspaceId: "workspace" });
    expect(selection.select.reportShareSlug).toBeUndefined();
    expect(selection.select.instagramAccount).toBeUndefined();
  });
  it("does not leak foreign campaigns or invent missing links", async () => {
    state.campaigns.findFirst.mockResolvedValue(null);
    await expect(getCampaign(context, "foreign")).rejects.toMatchObject({ status: 404 });
    state.campaigns.findFirst.mockResolvedValue({ id: "empty", trackedLinks: [] });
    expect(await getCampaign(context, "empty")).toMatchObject({ trackedDestinationUrl: null, secondaryDestinationUrl: null, trackedLinks: [] });
  });
});

describe("Instagram stats", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const denied = () => json({ error: { message: "Unsupported metric", code: 100 } }, 400);
  beforeEach(() => state.account.mockResolvedValue({ provider: "META", metaLogin: "UNIFIED", instagramId: "17", username: "nora", accessToken: "x" }));
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the other numbers when one metric is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      const metric = url.searchParams.get("metric");
      if (url.pathname.endsWith("/media")) return json({ data: [{ id: "1", media_type: "VIDEO", media_product_type: "REELS", timestamp: "t", like_count: 2, comments_count: 0 }] });
      if (metric === "reels_skip_rate") return denied();
      if (metric) return json({ data: metric.split(",").map(name => ({ name, values: [{ value: 7 }] })) });
      return json({ id: "17", username: "nora", followers_count: 9 });
    }));
    expect(await callTool(context, "get_post_stats", {})).toMatchObject({
      followers: 9, posts: [{ id: "1", views: 7, saves: 7, likes: 2, comments: 0, avgWatchMs: 7, skipRate: null }],
    });
    expect(state.account).toHaveBeenCalledWith("workspace");
  });
  it("reads a public account and refuses anything but a plain username", async () => {
    const fetch = vi.fn(async () => json({ business_discovery: { username: "rival", followers_count: 5, media: { data: [{ id: "2", media_type: "VIDEO", timestamp: "t", view_count: 40 }] } } }));
    vi.stubGlobal("fetch", fetch);
    expect(await callTool(context, "get_competitor_posts", { username: "rival" })).toMatchObject({ followers: 5, posts: [{ views: 40, likes: null }] });
    await expect(callTool(context, "get_competitor_posts", { username: "a){id}" })).rejects.toMatchObject({ status: 400 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("passes on Meta's reason without the token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => denied()));
    await expect(callTool(context, "get_competitor_posts", { username: "rival" })).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining("meta-token") });
  });
});

describe("posting reels", () => {
  const poster = { ...key, scopes: ["campaigns:read", "reels:publish"] };
  const json = (body: unknown) => new Response(JSON.stringify(body));
  const upload = (extra: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ caption: "hello", trial: "true", aiGenerated: "false", audioId: "42", ...extra })) form.set(name, value);
    form.set("video", new File(["movie"], "a.mp4", { type: "video/mp4" }));
    return new Request("https://example.test/api/v1/reels", { method: "POST", headers: { authorization: headers.authorization, "content-length": "500" }, body: form });
  };
  const publish = (id: string) => postReel(new Request("https://example.test/api/v1/reels/publish", { method: "POST", headers, body: JSON.stringify({ id }) }));
  beforeEach(() => state.account.mockResolvedValue({ provider: "META", metaLogin: "UNIFIED", instagramId: "17", username: "nora", accessToken: "x" }));
  afterEach(() => vi.unstubAllGlobals());

  it("refuses to upload or publish with a read-only key", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    expect((await uploadReel(upload())).status).toBe(403);
    expect((await publish("9")).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("prepares a reel with its song as a trial, without publishing it", async () => {
    state.keys.findUnique.mockResolvedValue(poster);
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json({ id: "9" })); vi.stubGlobal("fetch", fetch);
    expect(await (await uploadReel(upload({ coverMs: "7600" }))).json()).toEqual({ data: { id: "9" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toMatch(/graph\.facebook\.com\/v[\d.]+\/17\/media$/);
    const sent = JSON.parse(init.body as string);
    expect(sent).toMatchObject({ media_type: "REELS", caption: "hello", thumb_offset: 7600, audio_configuration: { audio_id: "42" }, trial_params: { graduation_strategy: "MANUAL" } });
    expect(sent.is_ai_generated).toBeUndefined();
    const name = sent.video_url.split("/").at(-1);
    const served = await waitingVideo(new Request(sent.video_url), { params: Promise.resolve({ name }) });
    expect(await served.text()).toBe("movie");
    expect((await waitingVideo(new Request(sent.video_url), { params: Promise.resolve({ name: "../../etc/passwd" }) })).status).toBe(404);
  });
  it("publishes only the reel it was given, and rejects bad details", async () => {
    state.keys.findUnique.mockResolvedValue(poster);
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json({ id: "77" })); vi.stubGlobal("fetch", fetch);
    expect((await uploadReel(upload({ audioId: "x" }))).status).toBe(400);
    expect((await uploadReel(upload({ coverMs: "-5" }))).status).toBe(400);
    expect((await publish("../me")).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(await (await publish("9")).json()).toEqual({ data: { postId: "77" } });
    expect(fetch.mock.calls[0][0]).toMatch(/\/17\/media_publish$/);
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ creation_id: "9" });
  });
  it("lists trending songs when there is no search", async () => {
    const fetch = vi.fn(async (_url: string) => json({ audio: [{ audio_id: "42", title: "Song", display_artist: "Band", on_platform_audio_preview_link: "https://www.instagram.com/x" }] })); vi.stubGlobal("fetch", fetch);
    expect(await (await audio(new Request("https://example.test/api/v1/audio", { headers }))).json()).toMatchObject({ data: [{ id: "42", artist: "Band", previewUrl: null, listenUrl: "https://www.instagram.com/x" }] });
    expect(new URL(fetch.mock.calls[0][0]).searchParams.has("search_query")).toBe(false);
  });
});

describe("request boundaries", () => {
  it("enforces Origin while permitting non-browser clients", () => {
    expect(() => checkOrigin(request({}))).not.toThrow();
    expect(() => checkOrigin(request({}, { origin: "https://evil.test" }))).toThrow("Origin not allowed");
  });
  it("bounds chunked JSON independent of Content-Length", async () => {
    await expect(readJson(request({ padding: "x".repeat(65536) }))).rejects.toMatchObject({ status: 413 });
    await expect(readJson(request({}, { "content-type": "text/plain" }))).rejects.toMatchObject({ status: 415 });
    await expect(readJson(new Request("https://example.test", { method: "POST", headers: { "content-type": "application/json" }, body: "{" }))).rejects.toMatchObject({ status: 400 });
  });
});
