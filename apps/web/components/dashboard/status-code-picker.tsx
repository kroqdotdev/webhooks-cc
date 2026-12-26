"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { FieldControl } from "@/components/ui/field";

const STATUS_CODES = [
  {
    group: "2xx Success",
    codes: [
      { value: "200", label: "200 OK" },
      { value: "201", label: "201 Created" },
      { value: "202", label: "202 Accepted" },
      { value: "204", label: "204 No Content" },
    ],
  },
  {
    group: "3xx Redirect",
    codes: [
      { value: "301", label: "301 Moved Permanently" },
      { value: "302", label: "302 Found" },
      { value: "304", label: "304 Not Modified" },
      { value: "307", label: "307 Temporary Redirect" },
      { value: "308", label: "308 Permanent Redirect" },
    ],
  },
  {
    group: "4xx Client Error",
    codes: [
      { value: "400", label: "400 Bad Request" },
      { value: "401", label: "401 Unauthorized" },
      { value: "403", label: "403 Forbidden" },
      { value: "404", label: "404 Not Found" },
      { value: "405", label: "405 Method Not Allowed" },
      { value: "409", label: "409 Conflict" },
      { value: "422", label: "422 Unprocessable Entity" },
      { value: "429", label: "429 Too Many Requests" },
    ],
  },
  {
    group: "5xx Server Error",
    codes: [
      { value: "500", label: "500 Internal Server Error" },
      { value: "502", label: "502 Bad Gateway" },
      { value: "503", label: "503 Service Unavailable" },
      { value: "504", label: "504 Gateway Timeout" },
    ],
  },
];

const ALL_PRESET_VALUES = STATUS_CODES.flatMap((g) => g.codes.map((c) => c.value));

/** "201 Created" for a known code, the number alone otherwise. */
export function statusLine(status: number): string {
  for (const group of STATUS_CODES) {
    const code = group.codes.find((c) => c.value === String(status));
    if (code) return code.label;
  }
  return String(status);
}

const CUSTOM_VALUE = "__custom__";

interface StatusCodePickerProps {
  id: string;
  value: string;
  /** Given a custom code as it is typed: check it with statusCodeProblem() before use. */
  onChange: (value: string) => void;
  label?: string;
}

export function StatusCodePicker({
  id,
  value,
  onChange,
  label = "Status code",
}: StatusCodePickerProps) {
  // "Custom..." picked while the value is still one of the list's.
  const [pickedCustom, setPickedCustom] = useState(false);
  const isCustom = pickedCustom || !ALL_PRESET_VALUES.includes(value);

  const handleSelectChange = (selected: string) => {
    setPickedCustom(selected === CUSTOM_VALUE);
    if (selected !== CUSTOM_VALUE) onChange(selected);
  };

  const handleCustomInput = (input: string) => {
    setPickedCustom(false);
    // Only allow digits, max 3 chars
    onChange(input.replace(/\D/g, "").slice(0, 3));
  };

  return (
    <div className="space-y-2">
      <Label htmlFor={id} className="font-bold text-xs">
        {label}
      </Label>
      <div className="flex gap-2">
        <Select value={isCustom ? CUSTOM_VALUE : value} onValueChange={handleSelectChange}>
          <SelectTrigger
            id={id}
            className={cn(
              "border border-border text-sm font-mono h-auto py-2",
              isCustom ? "w-36 shrink-0" : "w-full"
            )}
          >
            <SelectValue placeholder="Select status" />
          </SelectTrigger>
          <SelectContent className="border shadow-float">
            {STATUS_CODES.map((group, i) => (
              <SelectGroup key={group.group}>
                {i > 0 && <SelectSeparator className="bg-foreground/20" />}
                <SelectLabel className="font-bold text-xs text-muted-foreground">
                  {group.group}
                </SelectLabel>
                {group.codes.map((code) => (
                  <SelectItem
                    key={code.value}
                    value={code.value}
                    className="font-mono text-sm cursor-pointer"
                  >
                    {code.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
            <SelectSeparator className="bg-foreground/20" />
            <SelectGroup>
              <SelectItem value={CUSTOM_VALUE} className="font-bold text-sm cursor-pointer">
                Custom...
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>

        {isCustom && (
          <FieldControl
            className="flex-1 text-sm font-mono"
            type="text"
            inputMode="numeric"
            value={value}
            onChange={(e) => handleCustomInput(e.target.value)}
            placeholder="418"
            autoFocus
          />
        )}
      </div>
    </div>
  );
}
