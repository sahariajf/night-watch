import { handleDecide } from "@/lib/sequencer";

export const maxDuration = 30;

const MAX_BODY = 1_000_000;

export async function POST(request: Request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return Response.json({ error: "MALFORMED_JSON" }, { status: 400 });
  const reply = await handleDecide(raw);
  return Response.json(reply.body, { status: reply.status });
}
