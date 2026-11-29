import { Check } from "lucide-react";
import type { PlanComparisonValue } from "@/lib/billing/publicPlanCatalog";

/** One cell of the plan comparison table: a tick, a dash, or a short value. */
export function PlanComparisonCell({ value }: { value: PlanComparisonValue }) {
  if (value === true) {
    return (
      <span className="inline-flex items-center justify-center text-[#c2410c] dark:text-[#ff914d]">
        <Check aria-hidden="true" className="h-5 w-5" strokeWidth={2.5} />
        <span className="sr-only">Included</span>
      </span>
    );
  }

  if (value === false) {
    return (
      <span className="text-stone-400 dark:text-[#77777d]">
        <span aria-hidden="true">&mdash;</span>
        <span className="sr-only">Not included</span>
      </span>
    );
  }

  if (value === "—") {
    return (
      <span className="text-stone-400 dark:text-[#77777d]">
        <span aria-hidden="true">&mdash;</span>
        <span className="sr-only">Not specified</span>
      </span>
    );
  }

  return <span>{value}</span>;
}
