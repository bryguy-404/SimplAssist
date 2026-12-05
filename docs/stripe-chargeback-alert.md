# Chargeback alert: run sheet

Written 2026-12-05 for audit round 3. Nothing here has been applied, committed or deployed.

## What this does

When a customer's bank opens a dispute (a chargeback) on a payment, staff get an email naming the account, the amount, the bank's reason and Stripe's reply deadline, with a link to the dispute in Stripe. Before this, Stripe's message was accepted and ignored, so nobody was told.

It only reports. Nothing on the account is changed; pausing or canceling a disputing customer stays a decision for a person.

The email goes to the usual staff alert address: `A2P_REVIEW_EMAIL`, then `SUPPORT_EMAIL`, then the built-in support address. It is always sent from our own sender, so it does not depend on the account's partner or email setup.

## The one deploy step

**Turn on `charge.dispute.created` on the production Stripe webhook endpoint.** Without it Stripe never sends the message and the alert never runs. No error shows anywhere; it is simply silent.

1. Stripe dashboard (live mode) > Developers > Webhooks (Stripe may label it "Event destinations") > the endpoint that points at `/api/stripe/webhook`.
2. Edit the events it listens to and add `charge.dispute.created`. Leave every other event as it is.
3. Save. The signing secret does not change, so nothing needs updating in Railway.

Do this after the app is deployed. If the event is turned on first, the old code just acknowledges it and does nothing, which is harmless.

No database change is needed.

## Checking it works

In Stripe test mode, a payment with `4000 0000 0000 0259` (the test card Stripe documents for disputes) succeeds and is then disputed. With the event turned on for the test endpoint, the staff address should get "Payment dispute opened" within a minute or so, and the email says "(test mode)".

## If the email cannot be sent

The app answers Stripe with an error so Stripe delivers the message again later, and it keeps doing that for 12 hours (about half a dozen tries). After 12 hours it accepts the message, writes a loud error in the logs ("GIVING UP on the staff alert for dispute ...") and stops asking. The limit is there so that one email that will not send can never get the whole Stripe endpoint switched off, which would stop every billing message.

If that ever happens the dispute is not lost: it is still in the Stripe dashboard, and Stripe emails the account owner about disputes itself.

## Known limits

- Only new disputes are announced. Updates to a dispute and its final outcome are not.
- Matching the payment to an account is best-effort. If it cannot be matched, the email still goes out with the dispute ID to look up in Stripe.
- Not verified against real Stripe or real email: unit tests only.
