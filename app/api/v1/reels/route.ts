import { z } from "zod";
import { authenticateService, requireScope } from "@/lib/integrations/auth";
import { apiError, ApiError, checkOrigin } from "@/lib/integrations/http";
import { MAX_VIDEO_BYTES, prepareReel, reelStatus } from "@/lib/integrations/reels";

const fields = z.object({
  caption: z.string().min(1).max(2200),
  audioId: z.string().regex(/^\d{1,30}$/).optional(),
  coverMs: z.string().regex(/^\d{1,7}$/).transform(Number).optional(),
  trial: z.enum(["true", "false"]),
  aiGenerated: z.enum(["true", "false"]),
});

/** Upload a reel (multipart: video, caption, trial, aiGenerated, audioId, coverMs). Nothing is public until /publish. */
export async function POST(request: Request) {
  try {
    checkOrigin(request);
    const context = await authenticateService(request);
    requireScope(context, "reels:publish");
    const length = Number(request.headers.get("content-length"));
    if (!length || length > MAX_VIDEO_BYTES) throw new ApiError("A video of up to 100 MB is required", 413);
    const form = await request.formData().catch(() => { throw new ApiError("multipart/form-data required", 415); });
    const video = form.get("video");
    if (!(video instanceof File) || video.type !== "video/mp4") throw new ApiError("An MP4 video is required");
    const input = fields.safeParse(Object.fromEntries([...form].filter(([name]) => name !== "video")));
    if (!input.success) throw new ApiError("Invalid reel details");
    const { caption, audioId, coverMs, trial, aiGenerated } = input.data;
    const data = await prepareReel(context, new Uint8Array(await video.arrayBuffer()), {
      caption, audioId, coverMs, trial: trial === "true", aiGenerated: aiGenerated === "true",
    });
    return Response.json({ data }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}

export async function GET(request: Request) {
  try {
    checkOrigin(request);
    const context = await authenticateService(request);
    const id = new URL(request.url).searchParams.get("id") ?? "";
    if (!/^\d{1,30}$/.test(id)) throw new ApiError("Reel id required");
    return Response.json({ data: await reelStatus(context, id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}
