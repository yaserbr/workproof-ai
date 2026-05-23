import { NextResponse } from "next/server";
import {
  listPolicyFiles,
  savePolicyFiles,
  supportedPolicyExtensions,
} from "@/lib/policy-assistant";

export const runtime = "nodejs";

function isManagerRequest(request: Request) {
  return request.headers.get("x-demo-role") === "MANAGER";
}

export async function GET() {
  try {
    const files = await listPolicyFiles();
    return NextResponse.json({
      files,
      supportedExtensions: supportedPolicyExtensions(),
    });
  } catch {
    return NextResponse.json(
      { error: "Could not read policy files." },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  if (!isManagerRequest(request)) {
    return NextResponse.json(
      { error: "Only manager uploads are allowed." },
      { status: 403 },
    );
  }

  try {
    const formData = await request.formData();
    const rawFiles = formData.getAll("files");
    const files = rawFiles.filter((item): item is File => item instanceof File);

    if (!files.length) {
      return NextResponse.json(
        { error: "No files were provided." },
        { status: 400 },
      );
    }

    const result = await savePolicyFiles(files);
    const updatedFiles = await listPolicyFiles();

    if (result.rebuildError) {
      return NextResponse.json(
        {
          ...result,
          files: updatedFiles,
          error: result.rebuildError,
        },
        { status: 503 },
      );
    }

    return NextResponse.json({
      ...result,
      files: updatedFiles,
    });
  } catch {
    return NextResponse.json(
      { error: "Could not upload policy files." },
      { status: 500 },
    );
  }
}
