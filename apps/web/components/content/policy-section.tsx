/** A section of the terms, the privacy policy or the subprocessor list. */
export function PolicySection({
  id,
  title,
  children,
}: {
  id?: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="border-t pt-8 mt-8">
      <h2 className="text-xl font-bold mb-3">{title}</h2>
      <div className="space-y-3 text-sm text-muted-foreground">{children}</div>
    </section>
  );
}
