import { createInstagramContext, getAllUserMedia, getMediaInsights, getUserInfo } from "@/lib/instagram/provider";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { getPublicAccount, MetaApiError } from "@/lib/meta/client";
import { requireScope, type ServiceContext, type ServiceScope } from "./auth";
import { ApiError } from "./http";

export async function connectedAccount(context: ServiceContext, scope: ServiceScope = "campaigns:read") {
  requireScope(context, scope);
  const account = await getWorkspaceInstagramAccount(context.workspaceId);
  if (!account) throw new ApiError("No Instagram account connected", 404);
  return { username: account.username, instagram: await createInstagramContext(account) };
}

/** Meta's own reason is what makes a failure fixable; its message never holds the token. */
export function metaFailure(error: unknown): never {
  if (error instanceof MetaApiError) throw new ApiError(`Instagram: ${error.message}`, 502);
  throw error;
}

export async function getPostStats(context: ServiceContext) {
  const { username, instagram } = await connectedAccount(context);
  const [media, info] = await Promise.all([
    getAllUserMedia({ context: instagram, max: 100 }), getUserInfo({ context: instagram }),
  ]).catch(metaFailure);
  const read = (mediaId: string, metrics: string[]) =>
    getMediaInsights({ context: instagram, mediaId, metrics }).catch(() => null);
  const posts = [];
  // One rejected metric fails its whole request, so the newer ones are asked for separately.
  for (let i = 0; i < media.length; i += 5) {
    posts.push(...await Promise.all(media.slice(i, i + 5).map(async m => {
      const reel = m.media_product_type === "REELS";
      const [base, watch, skip] = await Promise.all([
        read(m.id, ["views", "reach", "saved", "shares"]),
        reel ? read(m.id, ["ig_reels_avg_watch_time"]) : null,
        reel ? read(m.id, ["reels_skip_rate"]) : null,
      ]);
      return {
        id: m.id, permalink: m.permalink ?? null, type: m.media_product_type ?? m.media_type,
        timestamp: m.timestamp, caption: m.caption ?? null,
        views: base?.views ?? null, reach: base?.reach ?? null, saves: base?.saved ?? null, shares: base?.shares ?? null,
        likes: m.like_count ?? null, comments: m.comments_count ?? null,
        avgWatchMs: watch?.ig_reels_avg_watch_time ?? null, skipRate: skip?.reels_skip_rate ?? null,
      };
    })));
  }
  return { username, followers: info.followers_count ?? null, posts };
}

export async function getCompetitorPosts(context: ServiceContext, username: string) {
  const { instagram } = await connectedAccount(context);
  if (instagram.provider !== "META" || !instagram.unifiedLogin) {
    throw new ApiError("Competitor lookup needs an account connected through Unified login");
  }
  const found = await getPublicAccount(instagram, username, instagram.instagramId).catch(metaFailure);
  return {
    username: found.username, followers: found.followers_count ?? null,
    posts: (found.media?.data ?? []).map(m => ({
      id: m.id, permalink: m.permalink ?? null, type: m.media_product_type ?? m.media_type,
      timestamp: m.timestamp, caption: m.caption ?? null,
      views: m.view_count ?? null, likes: m.like_count ?? null, comments: m.comments_count ?? null,
    })),
  };
}
