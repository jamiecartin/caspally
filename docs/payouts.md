# How payouts stay safe

The aim is that nobody is paid twice, and nobody is told they were paid when they weren't.

1. **Only one service has the keys.** `apps/payouts` holds the PayPal and Stripe credentials. The API never talks to either.
2. **Each contractor is checked again right before sending:** a verified payout account, a tax form, and a country that isn't blocked.
3. **Every try is written down before it's sent,** with its own key made from the run, the contractor and the number of the try. Stripe gets it as the idempotency key and PayPal as the item id, so both can refuse a repeat.
4. **No answer isn't treated as a failure.** The service asks what happened first. For Stripe it lists the run's transfers. For PayPal it sends the same batch again, which PayPal refuses as a duplicate and points to the original. A new try is made only when the last one definitely failed.
5. **A payment's status only moves forward.** A late or repeated message from a provider can't undo a newer one, and every message is kept as it arrived.
6. **A low balance doesn't stop everything.** The service sends what the balance covers, oldest first, and tells finance. The rest go out after a top-up.

A run closes when every payment is paid, held or carried over. Finance can pause sending, or go back to shadow mode, in one step.

## Going live

In shadow mode a run is recorded but sends nothing. Finance uploads its own totals as a CSV and explains each difference. After three approved runs in a row that match or are explained, one finance person asks to go live and a second person confirms.
