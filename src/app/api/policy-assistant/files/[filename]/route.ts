import { NextResponse } from "next/server";
import { deletePolicyFile } from "@/lib/policy-assistant";

export const runtime = "nodejs";

function isManagerRequest(request: Request) {
  return request.headers.get("x-demo-role") === "MANAGER";
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ filename: string }> },
) {
  if (!isManagerRequest(request)) {
    return NextResponse.json(
      { ok: false, error: "Only manager actions are allowed." },
      { status: 403 },
    );
  }

  try {
    const { filename: rawFileName } = await params;
    const decodedFileName = decodeURIComponent(rawFileName || "");

    const result = await deletePolicyFile(decodedFileName);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error },
        { status: 400 },
      );
    }

    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json(
      { ok: false, error: "Could not delete policy file." },
      { status: 500 },
    );
  }
}
