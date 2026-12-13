import { z } from "zod";
import { authenticateService } from "@/lib/integrations/auth";
import { apiError, ApiError, checkOrigin, readJson } from "@/lib/integrations/http";
import { publishReel } from "@/lib/integrations/reels";

/** Makes a prepared reel public on Instagram. */
export async function POST(request: Request) {
  try {
    checkOrigin(request);
    const context = await authenticateService(request);
    const input = z.object({ id: z.string().regex(/^\d{1,30}$/) }).strict().safeParse(await readJson(request));
    if (!input.success) throw new ApiError("Reel id required");
    return Response.json({ data: await publishReel(context, input.data.id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}
