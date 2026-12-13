import { authenticateService } from "@/lib/integrations/auth";
import { apiError, ApiError, checkOrigin } from "@/lib/integrations/http";
import { findAudio } from "@/lib/integrations/reels";

/** Trending audio, or a search with ?q=. ?type=original_sound for sounds instead of songs. */
export async function GET(request: Request) {
  try {
    checkOrigin(request);
    const context = await authenticateService(request);
    const params = new URL(request.url).searchParams;
    const type = params.get("type") ?? "music";
    if (type !== "music" && type !== "original_sound") throw new ApiError("type must be music or original_sound");
    const search = params.get("q")?.trim().slice(0, 100) || undefined;
    return Response.json({ data: await findAudio(context, type, search) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}
