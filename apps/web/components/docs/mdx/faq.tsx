"use client";

import { ChevronDown } from "lucide-react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";

export function FAQItem({ question, children }: { question: string; children: React.ReactNode }) {
  return (
    <Collapsible className="border-b border-border last:border-b-0">
      <CollapsibleTrigger className="group flex w-full items-center justify-between py-4 px-4 text-left font-bold hover:bg-muted transition-colors cursor-pointer">
        {question}
        <ChevronDown className="h-5 w-5 shrink-0 transition-transform group-data-panel-open:rotate-180" />
      </CollapsibleTrigger>
      <CollapsiblePanel className="px-4 pb-4 text-sm text-muted-foreground [&>p]:mb-2">
        {children}
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function FAQ({ children }: { children: React.ReactNode }) {
  return (
    <div className="my-6 overflow-hidden rounded-lg border border-border bg-card shadow-surface">
      {children}
    </div>
  );
}

FAQ.Item = FAQItem;
