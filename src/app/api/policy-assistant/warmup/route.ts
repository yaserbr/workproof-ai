import { NextResponse } from "next/server";
import { warmupPolicyAssistantWorker } from "@/lib/policy-assistant";

export const runtime = "nodejs";

export async function GET() {
  try {
    const result = await warmupPolicyAssistantWorker();
    if (!result.ok) {
      return NextResponse.json(result, { status: 503 });
    }

    return NextResponse.json(result);
  } catch {
    return NextResponse.json(
      { ok: false, ready: false, error: "Could not warm up policy worker." },
      { status: 500 },
    );
  }
}
