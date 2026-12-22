# BPO Console: auxiliary time monitoring for outsourced call centres

A web console that shows, in one look, whether each outsourcing partner keeps agents' auxiliary time (breaks, hold, coaching, wrap-up, training) within target, and whether last week's commitments actually worked.

**[Live demo](https://alexandreburhan.github.io/bpo-aux-console/)** · fictional data, French interface

![Weekly view](docs/screenshots/weekly.png)

> Anonymised version of a tool I built at work, published with my employer's agreement. All names, targets, table and column names are examples. No real data is included.

## The problem
A workforce manager reviews several partners every week, in about 10 minutes each. The numbers sat in spreadsheets, commitments were forgotten from one meeting to the next, and new hires were judged like experienced agents.

## What it does
- **Weekly review:** one tile per indicator with the gap to target, the trend and the number of agents over target.
- **Fair thresholds:** new hires (under 50 days) get a wider tolerance than experienced agents.
- **Commitment tracking:** each commitment is scored automatically the following week as effective, improving, excused by an IT incident, or without effect.
- **Monthly steering committee:** previous month against the one before, by week, activity and agent.
- **Meeting notes import:** Gemini extracts commitments and incidents from Google Meet notes. Nothing is saved until a person approves it.
- **Ready-to-send report:** email or Slack recap generated from the figures on screen.

![Monthly view](docs/screenshots/monthly.png)

## Architecture
```mermaid
flowchart LR
  BQ[(BigQuery<br/>agent x day)] -->|weekly trigger| GAS[Google Apps Script]
  GAS --> SH[(Google Sheets<br/>data and commitments)]
  MEET[Google Meet notes] -->|Gemini via BigQuery| GAS
  SH <--> WEB[Web console]
```

| File | Role |
|---|---|
| `Code.gs` | Configuration, BigQuery queries, weekly run |
| `Copil.gs` | Monthly steering committee |
| `WebAppBPO.gs` | Web app server: access control, commitments, notes import |
| `Index.html` | Interface, plain HTML, CSS and JavaScript without a framework |
| `Setup.gs` | First installation |
| `docs/` | Live demo and screenshots |

## Technical choices
- **Months are recomputed day by day**, never summed from ISO weeks, because weeks overlap months.
- **Ratios are weighted by paid hours**, and very small volumes are ignored so that one agent cannot show as 100 %.
- **Runs can be repeated safely:** each week is replaced, not appended. If a query fails, nothing is written and an email is sent.
- **Query cost is capped** with a maximum number of bytes billed per job.
- **Meeting text is passed as a query parameter**, and text typed by users cannot be read as a spreadsheet formula in the monthly tab.

## Try it
Open the [live demo](https://alexandreburhan.github.io/bpo-aux-console/), or open `Index.html` in a browser. Click **Copil** for the monthly view.

<details>
<summary>Install it on your own data</summary>

1. Create an Apps Script project, paste the files and enable the BigQuery advanced service.
2. Fill in `DEFAULT_CONFIG` in `Code.gs`, or use Script Properties with the same names.
3. Follow the order given at the top of `Setup.gs`.
4. Deploy as a web app and list the allowed emails in the `ALLOWED_USERS` property.

Expected table, one row per agent and day, durations in seconds: `work_date`, `type` (`'agent'`), `country`, `agent_role`, `site_name`, `activity_name`, `agent_id`, `tenure_days`, `sec_paid`, `sec_break`, `sec_hold`, `sec_coaching`, `sec_wrapup`, `sec_training`.
</details>

## Stack
Google Apps Script · BigQuery SQL · Google Sheets · JavaScript · Gemini

Built with the help of Claude Code.

## Licence
All rights reserved. The code is shared for viewing as part of my portfolio.
