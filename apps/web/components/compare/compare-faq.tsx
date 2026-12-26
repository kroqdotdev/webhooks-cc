import { Card } from "@/components/ui/card";

/** The questions at the end of a compare page, as cards; its frame carries their schema. */
export function CompareFaq({ items }: { items: readonly { question: string; answer: string }[] }) {
  return (
    <>
      <h2 className="text-2xl font-bold mb-4">Frequently asked questions</h2>
      <div className="space-y-4 mb-4">
        {items.map((item) => (
          <Card key={item.question}>
            <h3 className="font-bold mb-2">{item.question}</h3>
            <p className="text-muted-foreground text-sm">{item.answer}</p>
          </Card>
        ))}
      </div>
    </>
  );
}
