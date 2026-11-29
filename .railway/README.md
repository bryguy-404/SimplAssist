# Railway configuration

`railway.ts` in this folder describes every SimplAssist service on Railway:
the website and the four background workers. It replaces the `railway.toml`
files, which Railway is retiring (their docs say the old files stop being read
on 2027-01-01; the CLI warned of 2026-12-01).

Railway does not read this folder when it deploys. The file only takes effect
when someone runs `railway config apply`.

## Safe commands (read-only)

```bash
railway config plan
```

```bash
railway config migrate status
```

`plan` shows what an apply would change and changes nothing. It needs
Railway's helper package, which is not in `package.json`. Install it somewhere
temporary and link it in, or run `npm install railway --no-save`.

## Commands that change production

```bash
railway config apply
```

Run `plan` first and read every line. Apply only when the plan lists exactly
the change you meant to make.

## Rules

- **Never run `railway config migrate --apply`.** On 2026-11-29 its output
  gave all four workers the website's start command and pinned the website to
  an old commit. This file was built from `railway config pull` instead.
- **Every service must stay in the file.** A service removed from it is
  deleted on the next apply.
- **Keep each `source` line.** Removing one disconnects that service from
  GitHub.
- **Do not add commit pins.** With no pin in the file, an apply never moves a
  service to a different commit.
- **Variables are not managed here.** They stay in Railway.

## Status on 2026-11-29

- The four workers: `plan` reports "already up to date" (no changes).
- The website: `plan` refuses to run while the service still has its
  config-file path (`/railway.toml`) set. That path has to be cleared first
  (`railway config migrate cutover`, reversible with
  `railway config migrate undo`, no redeploy). Until then nothing here applies
  to the website.
- Do not delete `railway.toml` until after that step. Deleting it first makes
  the next website build fail to find its config file.
