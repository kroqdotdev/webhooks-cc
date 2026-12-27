import { Card } from "@/components/ui/card";

function ChooseCard({ name, needs }: { name: string; needs: string[] }) {
  return (
    <Card>
      <h2 className="text-xl font-bold mb-3">Choose {name} when you need</h2>
      <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
        {needs.map((need) => (
          <li key={need}>{need}</li>
        ))}
      </ul>
    </Card>
  );
}

/** Two cards: what speaks for webhooks.cc and what for the other tool. */
export function WhenToChoose({
  webhooksCc,
  other,
  otherNeeds,
}: {
  webhooksCc: string[];
  other: string;
  otherNeeds: string[];
}) {
  return (
    <div className="grid md:grid-cols-2 gap-4 mb-10">
      <ChooseCard name="webhooks.cc" needs={webhooksCc} />
      <ChooseCard name={other} needs={otherNeeds} />
    </div>
  );
}
