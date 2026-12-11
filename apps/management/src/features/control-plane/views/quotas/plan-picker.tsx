"use client";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/patterns/confirm-dialog";
import { FeatureAccess, useFeaturePrompt } from "@/components/patterns/feature-access";
import { NativeSelect } from "@/components/patterns/form";
import { formatNumber } from "@/lib/format";
import { PROJECT_ADMIN_REASON } from "../../model/access";
import { usePlans } from "../../view-models/catalog";
import { useAssignPlan, useEnvironmentPlan } from "../../view-models/environment";
import { useProjectEnvironment } from "../../view-models/project-environment";

/** The environment's plan. Changing live's plan changes what live traffic may do, so it is confirmed. */
export function PlanPicker() {
  const { organizationId, project, kind, canManage } = useProjectEnvironment();
  const plans = usePlans();
  const plan = useEnvironmentPlan();
  const [pending, setPending] = useState<string | null>(null);
  const access = useFeaturePrompt({ organizationId, projectId: project.id, kind });
  const assign = useAssignPlan({
    onSuccess: () => {
      toast.success("Plan updated");
      setPending(null);
    },
    onError: (error, planKey) => {
      setPending(null);
      if (!access.handle(error, { planKey })) toast.error(error.message);
    },
  });
  const options = (plans.data ?? []).filter((entry) => kind === "test" || entry.liveAllowed);
  const next = options.find((entry) => entry.planKey === pending);

  return (
    <>
      <NativeSelect
        aria-label={`${kind === "live" ? "Live" : "Test"} plan`}
        className="w-48"
        value={plan.data?.planKey ?? ""}
        disabled={!canManage || assign.isPending || plans.isPending}
        title={canManage ? undefined : PROJECT_ADMIN_REASON}
        onChange={(event) => {
          const value = event.target.value;
          if (!value) return;
          if (kind === "live") setPending(value);
          else assign.mutate(value);
        }}
      >
        <option value="">{kind === "test" ? "Test default" : "No plan"}</option>
        {options.map((entry) => (
          <option key={entry.planKey} value={entry.planKey}>
            {entry.displayName}
            {entry.requestsPerDay === null ? " · unlimited" : ` · ${formatNumber(entry.requestsPerDay)}/day`}
          </option>
        ))}
      </NativeSelect>
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title={`Switch live to the ${next?.displayName ?? pending} plan`}
        description={`Live's daily allowance becomes ${next?.requestsPerDay === null ? "unlimited" : `${formatNumber(next?.requestsPerDay ?? 0)} requests per UTC day`} from the next request.`}
        confirmLabel="Switch plan"
        busy={assign.isPending}
        onConfirm={() => pending && assign.mutate(pending)}
      />
      {access.dialog}
      <FeatureAccess feature="plan.upgrade" requestAccess={false} />
    </>
  );
}
