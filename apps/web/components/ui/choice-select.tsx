"use client";

import type { ComponentProps, ReactNode } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * A Select over a plain list: one item per choice, a string standing for
 * itself. An empty value shows the placeholder. The other props go to the
 * trigger.
 */
export function ChoiceSelect<Value extends string>({
  value,
  choices,
  onChange,
  disabled,
  placeholder,
  contentClassName,
  itemClassName,
  ...trigger
}: {
  value: Value | "";
  choices: readonly (Value | { value: Value; label: ReactNode })[];
  onChange: (next: Value) => void;
  disabled?: boolean;
  placeholder?: string;
  contentClassName?: string;
  itemClassName?: string;
} & Pick<ComponentProps<typeof SelectTrigger>, "id" | "aria-label" | "className" | "field">) {
  return (
    <Select<string>
      value={value}
      onValueChange={(next) => onChange(next as Value)}
      disabled={disabled}
    >
      <SelectTrigger {...trigger}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent className={contentClassName}>
        {choices.map((choice) => {
          const item = typeof choice === "string" ? { value: choice, label: choice } : choice;
          return (
            <SelectItem key={item.value} value={item.value} className={itemClassName}>
              {item.label}
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}
