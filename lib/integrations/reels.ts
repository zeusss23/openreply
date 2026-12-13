import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getBaseUrl } from "@/lib/env";
import { createReelContainer, getInstagramAudio, getReelContainer, publishReelContainer, type ReelDraft } from "@/lib/meta/client";
import type { ServiceContext, ServiceScope } from "./auth";
import { ApiError } from "./http";
import { connectedAccount, metaFailure } from "./instagram-stats";

// Instagram downloads the video from a public URL, so an upload waits here under an unguessable name.
// shortcut: the web server's own disk, so it needs a single web instance and a deploy drops waiting videos. Use a bucket if either changes.
const FOLDER = path.join(tmpdir(), "openreply-reels");
const KEEP_MS = 24 * 60 * 60 * 1000;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

async function unifiedAccount(context: ServiceContext, scope: ServiceScope) {
  const { instagram } = await connectedAccount(context, scope);
  if (instagram.provider !== "META" || !instagram.unifiedLogin) {
    throw new ApiError("Reels need an account connected through Unified login");
  }
  return instagram;
}

export async function findAudio(context: ServiceContext, type: "music" | "original_sound", search?: string) {
  const instagram = await unifiedAccount(context, "campaigns:read");
  const found = await getInstagramAudio(instagram, instagram.instagramId, type, search).catch(metaFailure);
  return found.map(a => ({
    id: a.audio_id, title: a.title ?? null, artist: a.display_artist ?? a.ig_username ?? null,
    durationMs: a.duration_in_ms ?? null, previewUrl: a.download_url ?? null, listenUrl: a.on_platform_audio_preview_link ?? null,
  }));
}

export async function readWaitingVideo(name: string) {
  if (!/^[a-f0-9]{64}\.mp4$/.test(name)) return null;
  return readFile(path.join(FOLDER, name)).catch(() => null);
}

/** Uploads the reel to Instagram but publishes nothing. */
export async function prepareReel(context: ServiceContext, video: Uint8Array, draft: Omit<ReelDraft, "videoUrl">) {
  const instagram = await unifiedAccount(context, "reels:publish");
  await mkdir(FOLDER, { recursive: true });
  for (const old of await readdir(FOLDER)) {
    const file = path.join(FOLDER, old);
    if (Date.now() - (await stat(file)).mtimeMs > KEEP_MS) await rm(file, { force: true });
  }
  const name = `${randomBytes(32).toString("hex")}.mp4`;
  await writeFile(path.join(FOLDER, name), video);
  const id = await createReelContainer(instagram, instagram.instagramId, { ...draft, videoUrl: `${getBaseUrl()}/api/v1/reels/video/${name}` }).catch(metaFailure);
  return { id };
}

export async function reelStatus(context: ServiceContext, id: string) {
  const instagram = await unifiedAccount(context, "reels:publish");
  const { status_code, status } = await getReelContainer(instagram, id).catch(metaFailure);
  return { status: status_code, detail: status ?? null };
}

export async function publishReel(context: ServiceContext, id: string) {
  const instagram = await unifiedAccount(context, "reels:publish");
  return { postId: await publishReelContainer(instagram, instagram.instagramId, id).catch(metaFailure) };
}
