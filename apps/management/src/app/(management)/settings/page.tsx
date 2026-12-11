import type { Metadata } from "next";
import { PageHeader } from "@/components/patterns/page-header";
import { Notice } from "@/components/patterns/notices";
import { PlatformSection } from "@/components/platform-admin-only";
import { AccountPanel } from "@/components/account-panel";
import { OrganizationSettingsPanel } from "@/features/control-plane/views/settings/organization-settings-panel";
import { GatewayDeploymentPanel } from "@/features/operations/deployment/views/gateway-deployment-panel";
import { PayoutPausePanel, PlatformOperatorsPanel } from "@/features/control-plane/views/settings/payout-controls";

export const metadata: Metadata = { title: "Settings" };

/**
 * Reads nothing from the server environment: this tree is serialized to every visitor, signed in or not,
 * and PlatformSection only hides it in the browser. Deployment settings load from a platform-only route.
 */
export default function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" description="Your account, this organization and, for platform operators, how this deployment is configured." />
      <AccountPanel />
      <OrganizationSettingsPanel />
      <PlatformSection>
      <h2 className="mt-2 text-sm font-semibold">Platform</h2>
      <PayoutPausePanel />
      <PlatformOperatorsPanel />
      <GatewayDeploymentPanel />
      <Notice title="Keep secrets server-side">
        Never put the platform credential, OAuth client secrets, PayMongo or Resend keys, or database URLs in <code className="font-mono">NEXT_PUBLIC_</code>{" "}
        variables. The platform credential belongs only in the server variable <code className="font-mono">API_CENTER_PLATFORM_ADMIN_SECRET</code>.
      </Notice>
      </PlatformSection>
    </>
  );
}
