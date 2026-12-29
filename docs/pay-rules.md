# The pay rules

What the [pay engine](../packages/pay-engine) does with a week of work.

## What gets paid

- A task is paid only after it's reviewed, in the first weekly run whose cut-off (Tuesday 23:59:59 UTC) comes after the review. Tasks nobody has reviewed wait for a later run.
- **Hourly:** approved tracked hours × the rate. A rejected task pays nothing.
- **Per task:** a fixed amount for each approved task. A rejected task pays nothing.
- **Hybrid:** a guaranteed amount for every reviewed task, approved or not, plus tracked hours × the rate if it's approved.
- Rates have dates. The rate in force when the work was done is used, and a contractor's own rate beats the project's.
- Money is counted in whole cents and time in whole seconds. Each line is rounded once, half a cent up.
- A paid task is never priced again, and its review is locked.

Each project's rates are in [config/projects](../config/projects). A change is a new entry with its own start date. Past entries are never edited.

## Bonuses

A lead asks for a bonus and finance approves it. There are five kinds: extra per hour, a multiplier for certain days or hours, a target number of tasks, a quality score, and a one-time amount. A cap is used up in contractor id order, and the run says when it was reached.

## Flags

Finance decides these before a run can be approved:

- more than 50 tracked hours in the week
- more than 3 times the person's average over the last 4 weeks
- an approved session with under 20% activity
- claimed time that differs from tracked time by more than 10 minutes or 5%, whichever is more, on approved work paid by the hour
- no verified payout account, no tax form, or no rate for the work

A missing payout account or rate can only be held, never included. Once live, the same goes for a missing tax form.

## Appeals

- A contractor can appeal a rejection once, within 14 days. A lead on the project decides, or finance when the only lead made the rejection.
- While an appeal is open, the task stays out of pay runs. A hybrid task still pays its guaranteed amount on time.
- If the rejection is overturned after the task was settled, the difference is paid once, as its own line, in the next run. It never counts towards a bonus.
