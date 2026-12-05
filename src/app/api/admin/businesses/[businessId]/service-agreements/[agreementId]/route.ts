import { NextRequest, NextResponse } from "next/server";
import { getAdminUser } from "@/lib/admin/auth";
import { serviceAgreementDownload } from "@/lib/agreements/download.server";

export async function GET(
  request: NextRequest,
  props: { params: Promise<{ businessId: string; agreementId: string }> }
) {
  if (!(await getAdminUser())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const params = await props.params;
  return serviceAgreementDownload(params.businessId, params.agreementId, request.nextUrl.searchParams.get("download") === "1");
}
