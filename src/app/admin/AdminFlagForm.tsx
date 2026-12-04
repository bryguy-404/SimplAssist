"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { primaryCtaCompactClass } from "@/lib/glass";
import type { BillingMode } from "@/types/database";

interface AdminFlagFormProps {
  businessId: string;
  billingMode: BillingMode;
  initial: {
    billing_pilot: boolean;
    billing_comped: boolean;
    billing_exempt: boolean;
    telnyx_submission_disabled: boolean;
    sms_overage_opt_in: boolean;
    billing_admin_notes: string | null;
  };
}

const FREE_ACCESS_FLAG_KEYS = [
  "billing_pilot",
  "billing_comped",
  "billing_exempt",
] as const;

type FlagValues = AdminFlagFormProps["initial"];

/**
 * Pilot, Comped and Billing exempt each give the account the Full plan with
 * no monthly text limit and no charge, and turning the last one off removes
 * that access at once. Returns the plain-language warning to confirm before
 * saving such a change, or null when the save does not change free access.
 */
export function describeFreeAccessChange(
  before: FlagValues,
  after: FlagValues,
): string | null {
  const hadFreeAccess = FREE_ACCESS_FLAG_KEYS.some((key) => before[key]);
  const hasFreeAccess = FREE_ACCESS_FLAG_KEYS.some((key) => after[key]);
  if (!hadFreeAccess && hasFreeAccess) {
    return (
      "This gives the account the Pro plan for free, with no monthly text limit.\n\n" +
      "It does not stop Stripe from charging a customer who already has a paid subscription. " +
      "Cancel that subscription in Stripe if they should not be billed.\n\n" +
      "Save this change?"
    );
  }
  if (hadFreeAccess && !hasFreeAccess) {
    return (
      "This removes the account's free access.\n\n" +
      "Unless it has an active paid subscription, its texting, chat and voice stop working right away.\n\n" +
      "Save this change?"
    );
  }
  if (!before.sms_overage_opt_in && after.sms_overage_opt_in) {
    return (
      "This lets the account keep texting past its monthly allowance.\n\n" +
      "Extra texts are not billed automatically yet, so they are free to the customer.\n\n" +
      "Save this change?"
    );
  }
  return null;
}

function describeFreeAccessKind(flags: FlagValues): string | null {
  const kinds = [
    flags.billing_pilot ? "pilot" : null,
    flags.billing_comped ? "comped" : null,
    flags.billing_exempt ? "billing exempt" : null,
  ].filter((kind): kind is string => kind !== null);
  return kinds.length > 0 ? kinds.join(" and ") : null;
}

export function AdminFlagForm({
  businessId,
  billingMode,
  initial,
}: AdminFlagFormProps) {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flags, setFlags] = useState(initial);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const warning = describeFreeAccessChange(initial, flags);
    if (warning && !window.confirm(warning)) return;
    setSaving(true);
    setError(null);

    const response = await fetch("/api/admin/business-flags", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        businessId,
        expectedBillingMode: billingMode,
        ...flags,
      }),
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
      };
      setError(payload.message ?? payload.error ?? "Could not update flags.");
      setSaving(false);
      return;
    }

    setSaving(false);
    router.refresh();
  }

  const partnerManaged = billingMode !== "stripe";
  const freeAccess = FREE_ACCESS_FLAG_KEYS.some((key) => flags[key]);
  const freeAccessKind = describeFreeAccessKind(flags);

  function setFreeAccess(enabled: boolean) {
    setFlags((current) => {
      // Turning it off clears all three stored flags, because any one of
      // them alone still grants free access.
      if (!enabled) {
        return {
          ...current,
          billing_pilot: false,
          billing_comped: false,
          billing_exempt: false,
        };
      }
      // Turning it back on restores whatever was saved; a new grant is
      // recorded as comped.
      const hadFreeAccess = FREE_ACCESS_FLAG_KEYS.some((key) => initial[key]);
      return hadFreeAccess
        ? {
            ...current,
            billing_pilot: initial.billing_pilot,
            billing_comped: initial.billing_comped,
            billing_exempt: initial.billing_exempt,
          }
        : { ...current, billing_comped: true };
    });
  }

  const checkboxClass =
    "mt-0.5 h-4 w-4 rounded accent-[#ea580c] dark:accent-[#ff914d]";
  const hintClass = "block text-xs text-stone-500 dark:text-[#bdbdbf]";
  const disabledClass = partnerManaged ? "text-stone-400 dark:text-[#666]" : "";

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="space-y-3">
        <label className={`flex items-start gap-2 text-sm ${disabledClass}`}>
          <input
            type="checkbox"
            checked={freeAccess}
            disabled={partnerManaged}
            onChange={(event) => setFreeAccess(event.target.checked)}
            className={checkboxClass}
          />
          <span>
            Free account
            <span className={hintClass}>
              Pro plan at no charge, with no monthly text limit.
              {freeAccessKind ? ` Recorded as ${freeAccessKind}.` : ""} This
              does not cancel a Stripe subscription the customer already pays
              for.
            </span>
          </span>
        </label>
        <label className={`flex items-start gap-2 text-sm ${disabledClass}`}>
          <input
            type="checkbox"
            checked={flags.sms_overage_opt_in}
            disabled={partnerManaged}
            onChange={(event) =>
              setFlags((current) => ({
                ...current,
                sms_overage_opt_in: event.target.checked,
              }))
            }
            className={checkboxClass}
          />
          <span>
            Allow texts past the monthly limit
            <span className={hintClass}>
              Extra texts are not billed yet, so they are free to the customer.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={flags.telnyx_submission_disabled}
            onChange={(event) =>
              setFlags((current) => ({
                ...current,
                telnyx_submission_disabled: event.target.checked,
              }))
            }
            className={checkboxClass}
          />
          <span>
            Hold carrier registration
            <span className={hintClass}>
              Nothing is sent to the carrier for this account while this is on.
            </span>
          </span>
        </label>
      </div>
      {partnerManaged && (
        <p className="text-xs text-stone-500 dark:text-[#bdbdbf]">
          This account is billed through a partner, so its partner plan decides
          what it gets. Free account and the text limit are set there.
        </p>
      )}
      <textarea
        value={flags.billing_admin_notes ?? ""}
        onChange={(event) =>
          setFlags((current) => ({
            ...current,
            billing_admin_notes: event.target.value,
          }))
        }
        placeholder="Internal notes"
        className="min-h-20 w-full rounded-md border border-[#e3dacc] bg-white px-3 py-2 text-sm text-stone-900 placeholder:text-stone-400 focus:outline-none focus:border-[#ea580c] focus:ring-2 focus:ring-[#ea580c]/25 dark:border-white/[0.12] dark:bg-white/[0.06] dark:text-[#f5f5f5] dark:placeholder:text-[#666] dark:focus:border-[#ff914d] dark:focus:ring-[#ff914d]/30"
      />
      {error && <p className="text-sm text-red-600">{error}</p>}
      <button
        type="submit"
        disabled={saving}
        className={`${primaryCtaCompactClass} py-2`}
      >
        {saving ? "Saving..." : "Save"}
      </button>
    </form>
  );
}
