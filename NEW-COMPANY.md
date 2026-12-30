# Setting up TaskTrack for a new company

Each company gets its **own website, own database and own Telegram bot**. Nothing is shared, so one company can never see another's work. Allow about an hour.

## Never share between companies

| | Why |
|---|---|
| Database (`MONGODB_URI`) | It holds everything |
| Database user | A leaked password then opens one company, not all |
| Telegram bot (`TELEGRAM_BOT_TOKEN`) | A bot delivers its messages to one site only |
| `JWT_SECRET`, `TELEGRAM_WEBHOOK_SECRET`, `CRON_SECRET` | They protect sign-ins and the site's private addresses |
| Groq key (`GROQ_API_KEY`), from a separate Groq account | One busy company would use up the others' AI allowance |

## Steps

1. **Pick a short name** for the company, e.g. `acme`. Use it everywhere below.
2. **Database** (MongoDB Atlas)
   - Create a new project and cluster for the company.
   - Create a database user for it, with a new password.
   - Copy the connection string and put the short name in it as the database: `…mongodb.net/tasktrack-acme`.
3. **Telegram bot:** message @BotFather → `/newbot`, then `/setprivacy` → **Disable**. Copy the token and the username.
4. **AI:** create a Groq account and key for the company. A busy team needs a paid plan.
5. **Website** (Render): New → Blueprint → this repo, and change the service name to `tasktrack-acme`. Render asks for:
   - `COMPANY_ID`: `acme`
   - `MONGODB_URI`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `GROQ_API_KEY`: from the steps above
   - `ADMIN_EMAILS`: who runs it at the company
   - `APP_URL`: the site's address, without a slash at the end
   - The three secrets are generated for you, different for each site.
6. **Scheduler** (cron-job.org): call `https://<their-site>/api/cron?key=<their CRON_SECRET>` every 5 minutes.
7. **Google sign-in** (optional): add `https://<their-site>/api/auth/google/callback` to the OAuth client, and set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
8. **People:** the admin signs up first, then the team. Then set `ALLOW_REGISTRATION=false`: until you do, anyone who finds the sign-up page can make themselves a Manager.

## Check before you hand it over

- [ ] Sign in as the admin: the board is **empty**. If you see any tickets, stop: it's using someone else's database.
- [ ] The site opens. If every page fails and the log says *"This database belongs to another company's site"*, `MONGODB_URI` or `COMPANY_ID` is wrong. That message is the safeguard working.
- [ ] Their bot answers in their group, and not in anyone else's.
- [ ] `ALLOW_REGISTRATION` is `false`.

## Good to know

- **Updates reach every company at once.** Each site deploys when `main` changes. To update companies one at a time, turn off Auto-Deploy on their sites in Render.
- **`COMPANY_ID` stays with the database.** The first start writes it there. Don't change or remove it later, or the site won't start.
- **When a company leaves,** delete their Render service, Atlas project, bot, Groq key and scheduler job.
