"use client"

import type { ReactNode } from "react"
import { Radio } from "@base-ui/react/radio"
import { RadioGroup } from "@base-ui/react/radio-group"

import { cn } from "@/lib/utils"

export type SegmentedOption<T extends string> = {
  value: T
  label: ReactNode
  /** Extra classes for this option, e.g. the live accent. */
  className?: string
}

/**
 * A row of mutually exclusive options (test/live, a time range, a theme). Built on Base UI's radio group, so
 * it is one Tab stop and the arrow keys move the choice, as screen-reader and keyboard users expect.
 * Style the chosen option with `data-checked:` classes.
 */
export function SegmentedControl<T extends string>({
  label,
  value,
  onValueChange,
  options,
  className,
  itemClassName,
}: {
  /** The accessible name of the group. */
  label: string
  value: T
  onValueChange: (value: T) => void
  options: readonly SegmentedOption<T>[]
  className?: string
  itemClassName?: string
}) {
  return (
    <RadioGroup
      aria-label={label}
      value={value}
      onValueChange={(next) => onValueChange(next as T)}
      className={className}
    >
      {options.map((option) => (
        <Radio.Root
          key={option.value}
          value={option.value}
          className={cn(
            "cursor-pointer outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/30",
            itemClassName,
            option.className
          )}
        >
          {option.label}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}
