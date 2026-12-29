# Caspally

Checks a week of contractor work and pays it. Reviewers approve tasks, project leads confirm the totals, finance decides anything unusual, and one approval pays everyone.

**[Try the live demo](https://jamiecartin.github.io/caspally/)**: play each person in turn, from checking the hours to payday. The whole app runs in your browser, database included, with made-up people and money.

![The weekly pay run, with flagged payments waiting for a decision](docs/images/pay-run.png)

## What it does

- **Work is reviewed before it's paid.** The review screen puts tracked time next to the hours the contractor claimed, and shows what approving or rejecting would pay.
- **The weekly pay run has clear steps.** Leads confirm their own projects, finance decides each flagged payment, then one approval pays everyone who isn't held.
- **No one signs off alone.** Whoever confirms a project can't approve the run, and nobody decides an appeal against their own rejection.
- **It never guesses with money.** If PayPal or Stripe doesn't answer, the app asks what happened before it tries again, so nobody is paid twice.
- **Contractors see their pay, task by task.** They can appeal a rejection, connect a payout account and send a tax form.
- **New installs start in shadow mode.** Runs are recorded and compared with your own totals, and no money moves until three runs in a row match and a second person agrees.

![What a contractor sees: the next payment, line by line](docs/images/contractor.png)

## Run it

You need Node.js 24.

```bash
npm install
npm run dev:api     # the server, with sample data
npm run dev:web     # the app, in a second terminal
```

Open http://localhost:5173 and pick a person. No database, keys or accounts are needed: the data is kept in `.data/`, emails are written to a file there, and payouts go to stand-ins that move no money. Delete `.data/` to start again.

## How it's built

```
apps/api              The server: Fastify
apps/review-web       The screens for reviewers, leads, finance and contractors: React and Vite
apps/payouts          A separate service that talks to PayPal and Stripe, and the only one with their keys
apps/demo             The live demo: the same server, screens and database on one page
packages/pay-engine   Works out who is owed what. Plain functions, no database
packages/payrun       The weekly run: calculate, confirm, flag, approve, go live
packages/workflow     Bonuses, appeals, tax forms and what contractors see
packages/payouts      Sending payments safely, and the PayPal and Stripe clients
packages/notify       Messages in the app and by email
packages/importers    Brings in tracked time from Hubstaff and old reviews from a spreadsheet
db/migrations         The PostgreSQL tables, with rules that lock paid work and the audit log
```

Three places to start reading:

- [run.ts](packages/pay-engine/src/run.ts) turns a week of reviewed tasks into payments and flags. [The pay rules](docs/pay-rules.md) say what it should do.
- [signoff.ts](packages/payrun/src/signoff.ts) decides who may confirm, hold and approve, and when.
- [service.ts](packages/payouts/src/service.ts) sends the money. [How payouts stay safe](docs/payouts.md) explains the order it does things in.

## Work on it

| Command | What it does |
| --- | --- |
| `npm run check` | Licenses, project pay terms, types and all the tests. The tests use a real PostgreSQL that runs inside Node, so there is nothing to set up |
| `npm run build:demo`, then `npm run test:browser` | The app and the demo in Chromium. Run `npx playwright install chromium` once first |
| `npm run replay -- fixtures/sample-week.json` | Runs a past week through the pay engine and compares each person's total with what they were paid |

GitHub Actions runs all of these on every push and publishes the demo from `main` when they pass. [Setting it up](docs/setup.md) covers a real database, imports, email and payouts.

## Limits

- **There is no real sign-in yet.** You pick a person from a list, and the server refuses to start that way in production.
- **It has never sent real money.** The PayPal, Stripe, Hubstaff and Amazon email connections are tested against recorded or simulated answers, not live accounts.
- Tax forms cover the W-9 and the W-8BEN. Businesses outside the US need a W-8BEN-E, which isn't included.
- The list of countries that can't be paid starts empty, and checking it against sanctions rules is up to whoever runs it.
- Everything is in English and pays in US dollars.

## License

[MIT](LICENSE). Every package it uses has a permissive license, and the checks fail if one doesn't.
