# FPL pre-deadline agent

Posts your Gameweek plan to Slack about **one day before every FPL deadline**: transfers (hits only when worth it), best XI, bench order, captain and vice, injury flags, and chips left.

## How it decides
- **Expected points (xP):** starts from FPL's own `ep_next` for the coming gameweek, then projects the next 3 gameweeks using fixture difficulty (doubles and blanks included) and injury/doubt status.
- **Transfers:** searches 1- and 2-transfer moves (and repeats, so banked free transfers get used, up to 4 moves), respecting budget, squad shape and the 3-per-club limit.
  - A free transfer is used only if it gains 1+ xP; otherwise it says **roll**.
  - A **-4 hit** is suggested only if the gain beats the hit by 2+ xP.
- **Lineup:** best formation for the coming gameweek, captain = highest xP, bench ordered by xP.

## Setup (≈5 min, works from the GitHub app/website on iPhone)
1. Create a new GitHub repo (e.g. `fpl-agent`).
2. Add `fpl-agent.js` at the repo root.
3. Add the workflow at **`.github/workflows/fpl-agent.yml`** (type that full path as the file name in GitHub's "Add file → Create new file").
4. Repo **Settings → Secrets and variables → Actions → New repository secret**:
   `SLACK_WEBHOOK_URL` = your existing Slack Incoming Webhook URL.
5. **Actions** tab → *FPL pre-deadline brief* → **Run workflow** to send a test brief right away.

After that it runs on its own every day and only posts on the day before a deadline.

## Good to know
- **Free transfers are estimated** from your transfer history. If the count is ever off (FPL sometimes tops people up), set a repo variable `FREE_TRANSFERS`, or enter it when running manually.
- Prices use current player prices; your actual sell price can be a bit lower if a player rose since you bought him, so double-check tight-budget moves in the app.
- GitHub pauses scheduled workflows after 60 days with no repo activity. If the briefs stop, open the Actions tab and re-enable it.
- It recommends only; you make the moves in the FPL app.
