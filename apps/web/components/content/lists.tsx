import { Check } from "lucide-react";

/** The numbered steps of a marketing page. */
export function StepList({ steps }: { steps: readonly { name: string; text: string }[] }) {
  return (
    <ol className="space-y-4">
      {steps.map((step, i) => (
        <li key={step.name} className="flex gap-4">
          <span className="w-9 h-9 border rounded-md bg-primary text-primary-foreground flex items-center justify-center font-bold shrink-0 shadow-surface">
            {i + 1}
          </span>
          <div>
            <h3 className="font-bold mb-0.5">{step.name}</h3>
            <p className="text-muted-foreground text-sm">{step.text}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Short facts with a check mark, in two columns. */
export function CheckList({ items }: { items: readonly string[] }) {
  return (
    <ul className="grid sm:grid-cols-2 gap-3">
      {items.map((item) => (
        <li key={item} className="flex items-start gap-3">
          <Check className="h-5 w-5 text-primary shrink-0 mt-0.5" aria-hidden />
          <span className="text-sm">{item}</span>
        </li>
      ))}
    </ul>
  );
}
