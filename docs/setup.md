# Setting it up

`npm run dev:api` needs none of this. These are the settings for a real database and real services. The app has no real sign-in yet, so treat this as groundwork and not as a guide to production.

## Database and weekly run

Set `DATABASE_URL` to use PostgreSQL. Without it, the commands use the local database in `.data/pglite`, which only one process can open at a time.

Run `npm run pay-run -- job` every hour. It creates each week's run, keeps a preview up to date until the cut-off, then makes the official calculation once. `npm run pay-run -- status <run id>` prints where a run stands.

## Bringing in work

- **Hubstaff time:** copy `config/hubstaff.example.json` to `config/hubstaff.json` and match the project ids. Then run `HUBSTAFF_ACCESS_TOKEN=… HUBSTAFF_ORG_ID=… npm run import:hubstaff -- --from YYYY-MM-DD --to YYYY-MM-DD`. People are matched by email.
- **Old reviews from a spreadsheet:** copy `config/spreadsheet-map.example.json` to `config/spreadsheet-map.json` and match the column names. Then run `npm run import:spreadsheet -- --file reviews.csv --dry-run`, fix what it lists, and run it again without `--dry-run`.
- **Automatic quality checks:** send scores to `POST /api/auto-qa/results` with the `CASPALLY_SERVICE_TOKEN` as a bearer token.
- **Payout accounts:** `npm run import:payout-accounts -- --file accounts.csv` shows what would change, and `--apply` writes it. The columns are contractor, rail (`paypal` or `stripe`), account and, if you like, verified. Bank details are refused.

## Settings

| Setting | For |
| --- | --- |
| `CASPALLY_SES_REGION`, `CASPALLY_EMAIL_FROM` and the usual `AWS_…` credentials | Sending email through Amazon SES |
| `CASPALLY_PORTAL_URL` | Where PayPal and Stripe send contractors back to |
| `CASPALLY_PAYOUT_SERVICE_URL`, `CASPALLY_PAYOUT_SERVICE_TOKEN` | How the API reaches the payout service. Both sides use the same token |
| `CASPALLY_TAX_KEYS` | Encrypts tax numbers: `id:<32 bytes, base64>`, separated by commas. The first one encrypts. Keep them away from database backups |

## Payout service

`npm run payouts` starts it. It needs `DATABASE_URL` and:

- **PayPal:** `CASPALLY_PAYPAL_CLIENT_ID`, `CASPALLY_PAYPAL_CLIENT_SECRET`, `CASPALLY_PAYPAL_ENV` (`sandbox` or `live`), `CASPALLY_PAYPAL_WEBHOOK_ID`
- **Stripe:** `CASPALLY_STRIPE_SECRET_KEY`, `CASPALLY_STRIPE_WEBHOOK_SECRET`

Provider messages arrive at `/webhooks/paypal` and `/webhooks/stripe`. Without a webhook id or secret, the service asks for updates instead.
