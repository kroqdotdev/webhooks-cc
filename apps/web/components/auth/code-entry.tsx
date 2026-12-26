"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

// What the pages a person answers a request on by its code (/approve and
// /cli/verify) share.

export const CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

/** XXXX-XXXX from whatever was typed or pasted. */
export function formatCode(value: string): string {
  const cleaned = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.length <= 4 ? cleaned : `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

export function EnterCode(props: {
  title: string;
  inputId: string;
  onSubmit: (code: string) => void;
  /** Where the code is found. */
  children: React.ReactNode;
}) {
  const [value, setValue] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (CODE_PATTERN.test(value)) props.onSubmit(value);
      }}
    >
      <h1 className="text-2xl font-bold mb-2 text-center">{props.title}</h1>
      <p className="text-muted-foreground mb-6 text-center">{props.children}</p>
      <label htmlFor={props.inputId} className="sr-only">
        Code
      </label>
      <Input
        id={props.inputId}
        value={value}
        onChange={(e) => setValue(formatCode(e.target.value))}
        placeholder="XXXX-XXXX"
        className="h-14 text-center text-2xl tracking-[0.3em] font-mono mb-4"
        maxLength={9}
        autoComplete="off"
        autoFocus
      />
      <Button type="submit" className="w-full h-12 text-base" disabled={!CODE_PATTERN.test(value)}>
        Continue
      </Button>
    </form>
  );
}

/** How a request ended, in place of the form. */
export function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="text-center">
      <h1 className="text-2xl font-bold mb-3">{title}</h1>
      <p className="text-muted-foreground">{children}</p>
    </div>
  );
}
