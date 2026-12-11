"use client";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorPanel } from "@/components/patterns/notices";
import { DescriptionList, Panel } from "@/components/patterns/panel";
import { StatusBadge } from "@/components/patterns/status-badge";
import { useDeploymentInfo } from "../view-models/deployment";

/** Where the console server calls the gateway, loaded from a platform-only route. */
export function GatewayDeploymentPanel() {
  const deployment = useDeploymentInfo();
  return (
    <Panel title="Gateway" description="The console server calls the gateway's admin routes at this address.">
      {deployment.error ? (
        <ErrorPanel title="Deployment settings could not be loaded" error={deployment.error} />
      ) : !deployment.data ? (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading deployment settings">
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-3/4" />
        </div>
      ) : (
        <DescriptionList
          items={[
            {
              label: "Console deployment",
              value: <StatusBadge tone={deployment.data.environment.isLive ? "danger" : "neutral"}>{deployment.data.environment.label}</StatusBadge>,
            },
            {
              label: "Platform credential",
              value: (
                <StatusBadge tone={deployment.data.hasPlatformSecret ? "success" : "danger"}>
                  {deployment.data.hasPlatformSecret ? "Configured" : "Missing"}
                </StatusBadge>
              ),
            },
            { label: "Server gateway URL", value: <span className="font-mono text-xs">{deployment.data.apiCenterBaseUrl}</span> },
            { label: "Browser gateway URL", value: <span className="font-mono text-xs">{deployment.data.publicApiCenterBaseUrl}</span> },
            { label: "Google Cloud project", value: <span className="font-mono text-xs">{deployment.data.googleCloudProject || "Not configured"}</span> },
          ]}
        />
      )}
    </Panel>
  );
}
