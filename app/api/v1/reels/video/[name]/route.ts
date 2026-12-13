import { readWaitingVideo } from "@/lib/integrations/reels";

/** Public on purpose: Instagram fetches the video from here. The name is the secret, and files go after a day. */
export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const video = await readWaitingVideo((await params).name);
  if (!video) return new Response(null, { status: 404 });
  return new Response(new Uint8Array(video), { headers: { "Content-Type": "video/mp4", "Content-Length": String(video.byteLength), "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}
