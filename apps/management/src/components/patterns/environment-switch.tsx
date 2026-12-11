"use client";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { cn } from "@/lib/utils";

type EnvironmentKind = "test" | "live";

const OPTIONS = (["test", "live"] as const).map((kind) => ({
  value: kind,
  label: (
    <>
      <span aria-hidden className={cn("size-1.5 rounded-full", kind === "live" ? "bg-live" : "bg-muted-foreground/60")} />
      {kind === "test" ? "Test" : "Live"}
    </>
  ),
  className: kind === "live" ? "data-checked:text-live" : undefined,
}));

/** Test and live are separate; live is marked red wherever it is selected. */
export function EnvironmentSwitch({
  value,
  onChange,
  className,
}: {
  value: EnvironmentKind;
  onChange: (value: EnvironmentKind) => void;
  /** The track's background, which differs between the sidebar and page content. */
  className?: string;
}) {
  return (
    <SegmentedControl
      label="Environment"
      value={value}
      onValueChange={(next) => next !== value && onChange(next)}
      options={OPTIONS}
      className={cn("grid grid-cols-2 gap-0.5 rounded-md bg-muted p-0.5", className)}
      itemClassName="flex h-7 items-center justify-center gap-1.5 rounded-[5px] text-xs font-medium text-muted-foreground transition-colors hover:text-foreground data-checked:bg-card data-checked:text-foreground data-checked:shadow-xs dark:data-checked:bg-input/40"
    />
  );
}
