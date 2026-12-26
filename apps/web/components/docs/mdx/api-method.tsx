import { cn } from "@/lib/utils";
import { getMethodColor } from "@/types/request";

export function ApiMethod({
  method,
  path,
  title,
  children,
}: {
  method: string;
  path: string;
  title: string;
  children: React.ReactNode;
}) {
  // RUN, for a call that is not a request, is not a method.
  const color =
    method === "RUN" ? "bg-muted text-foreground" : getMethodColor(method.toUpperCase());

  return (
    <div className="my-8 rounded-lg border border-border bg-card shadow-surface">
      <div className="border-b border-border p-4">
        <div className="flex items-center gap-3 mb-1">
          <span
            className={cn(
              "px-2 py-0.5 text-xs font-bold uppercase rounded-sm border border-transparent",
              color
            )}
          >
            {method}
          </span>
          <code className="font-mono text-sm font-bold">{path}</code>
        </div>
        <h3 className="font-bold text-lg mt-2">{title}</h3>
      </div>
      <div className="p-4 [&>p]:mb-3">{children}</div>
    </div>
  );
}

export function ParamTable({ children }: { children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto my-4 [&>table]:w-full [&>table]:text-sm [&_th]:text-left [&_th]:font-bold [&_th]:py-2 [&_th]:px-3 [&_th]:border-b [&_th]:border-border [&_td]:py-2 [&_td]:px-3 [&_td]:border-b [&_td]:border-foreground/20 [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_code]:font-mono [&_code]:border [&_code]:border-foreground/20">
      {children}
    </div>
  );
}
