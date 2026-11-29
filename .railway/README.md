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

- The website's config-file path (`/railway.toml`) was cleared with
  `railway config migrate cutover`. No service reads a config-file path now.
- `plan` reports "already up to date" for all five services, so nothing has
  needed applying.
- The four `railway*.toml` files were then removed from the repository. Only
  the website ever read one; the workers' settings were always stored in
  Railway itself.
