import { PricingCTA } from "@/components/landing/pricing-cta";
import { Card } from "@/components/ui/card";

/** The inverted sign-up card that closes a marketing page; `children` is its sentence. */
export function SignUpCard({
  heading,
  note,
  children,
}: {
  heading: string;
  /** Follows "No credit card" under the button. */
  note?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Card interactive className="bg-foreground text-background text-center py-12">
      <h2 className="text-2xl md:text-3xl font-bold mb-3">{heading}</h2>
      <p className="opacity-80 mb-6 max-w-md mx-auto">{children}</p>
      <div className="flex justify-center">
        <PricingCTA inverted />
      </div>
      <p className="text-sm opacity-80 mt-6">No credit card{note}</p>
    </Card>
  );
}
