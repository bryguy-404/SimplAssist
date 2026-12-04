import { redirect } from "next/navigation";
import { VoicemailInbox } from "@/components/voicemail/VoicemailList";
import { requireWorkspacePageAccess } from "@/lib/customer/workspaceRouteResponse.server";
import { getDashboardBusinessContext } from "@/lib/dashboard/context";
import { body, ink } from "@/lib/theme-v2/theme";

export default async function VoicemailsPage() {
  await requireWorkspacePageAccess();
  const context = await getDashboardBusinessContext();
  if (context.status === "unauthenticated") redirect("/login");
  if (context.status !== "resolved") redirect("/onboarding");

  return (
    <div className="space-y-6">
      <header>
        <h1 className={`text-2xl font-bold ${ink}`}>Voicemails</h1>
        <p className={`mt-1 text-sm ${body}`}>
          Messages callers left after your voicemail greeting. Each one is kept
          for 30 days.
        </p>
      </header>
      <VoicemailInbox />
    </div>
  );
}
