import { NextResponse } from "next/server";
import {
  askPolicyAssistant,
  POLICY_ASSISTANT_SERVICE_DOWN_MESSAGE,
} from "@/lib/policy-assistant";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const payload = (await request.json()) as { question?: unknown };
    const question =
      typeof payload.question === "string" ? payload.question.trim() : "";

    if (!question) {
      return NextResponse.json(
        { error: "Question is required." },
        { status: 400 },
      );
    }

    const result = await askPolicyAssistant(question);

    if (result.error === POLICY_ASSISTANT_SERVICE_DOWN_MESSAGE) {
      return NextResponse.json(
        { error: POLICY_ASSISTANT_SERVICE_DOWN_MESSAGE },
        { status: 503 },
      );
    }

    if (result.error) {
      return NextResponse.json(
        { error: "Policy Assistant could not process your request right now." },
        { status: 502 },
      );
    }

    return NextResponse.json(result);
  } catch {
    return NextResponse.json(
      { error: "Could not process the request." },
      { status: 500 },
    );
  }
}
