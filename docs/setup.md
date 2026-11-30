# Setup: running er-trade-calc and connecting it to Claude / ChatGPT

Everything runs from the repo. Nothing at runtime, in tests or in CI contacts Emilia's sites. The calculator runs on the extracted data in `packages/data/gen/`; Emilia's source files are not redistributed here.

## Local (zer0's Mac)
```bash
nvm use            # Node 22 (.nvmrc)
corepack enable    # pnpm 12.18.0 from package.json "packageManager"
pnpm install
pnpm test          # golden tests (planner-verified numbers must pass exactly)
pnpm typecheck
```

### CLI
```bash
pnpm -s ertc attacks my-build.json
pnpm -s ertc trade str.json dex.json --a "2h R1 1" --b "2h R1 1"
pnpm -s ertc trade str.json dex.json --a "2h R1 1" --b "2h R1 1" --offset 3 --input-delay-b 2 --breakdown
pnpm -s ertc hit str.json dex.json --a "Storm Blade - Wind Slash 1" --hits-a wind --scenario duel-start
pnpm -s ertc sweep str.json dex.json --a "2h R1 1" --b "2h R1 1" --rl-a 95..125
pnpm -s ertc legal my-build.json
pnpm -s ertc explain defence curve
pnpm -s ertc assumptions
```
Builds are the JSON you get from the planner's **Export and save**, or the neutral form used in `fixtures/golden/damage.json`.
Add `--json` for machine output, `--breakdown` for the full calculation, `--ignore-rules` to calculate an illegal setup (flagged).
`-s` just hides pnpm's own "$ tsx …" line.

## MCP server

The same tools in both modes (your AI sees the list when it connects). Locally (stdio), builds are passed inline as JSON (planner
export or the short neutral form that `build_summary` / `edit_build` return); nothing is stored. The hosted server takes builds only by
code from the Discord bot (`K7QX-92MD`, `K7QX-92MD opponent`, `K7QX-92MD you v2`): `edit_build` with a code saves the edited build as a
new version under that code, results show builds as fingerprints instead of full JSON, and every result names the builds it used.

### Local, stdio — Claude Code
```bash
claude mcp add er-trade-calc -- pnpm -s --dir ~/Developer/er-trade-calc mcp:stdio
```
Keep the `-s`: over stdio, stdout is the protocol channel and must carry nothing else (a test runs exactly this command).
Check with `claude mcp list`, then ask e.g. *"Use er-trade-calc to trade these two builds with 2h R1 1"* and paste the exports.

### Local, stdio — Claude desktop
Add to the desktop app's MCP config file (Settings → Developer → Edit Config, `claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "er-trade-calc": {
      "command": "/ABSOLUTE/PATH/TO/pnpm",
      "args": ["-s", "--dir", "/ABSOLUTE/PATH/TO/er-trade-calc", "mcp:stdio"]
    }
  }
}
```
Use the absolute path from `which pnpm`: the desktop app doesn't load your shell's nvm PATH. Restart the app afterwards.

### Local, HTTP
```bash
pnpm mcp:http                # http://localhost:3000/mcp  and  http://localhost:3000/health
PORT=4000 pnpm mcp:http
```
`/health` returns 200 only after the data is loaded and the self-test reproduces the planner's 286/243.

## Hosted (Railway)
`railway.json` configures build (`pnpm install --frozen-lockfile`), start (`pnpm -s mcp:http`) and the `/health` healthcheck.
Railway sets `PORT`. Variables already set: `GAME_PATCH=1.17`, `NODE_ENV=production` (pnpm then skips devDependencies — everything the
server needs at runtime is a regular dependency; checked with a production install). Optional: `RATE_LIMIT_PER_MINUTE` (default 60 per IP).
Merging to `main` deploys. After the first deploy, add `PUBLIC_URL` (the domain Railway generates). The MCP endpoint is `${PUBLIC_URL}/mcp`.
No auth in phase 1 (read-only calculator, no user data stored). No CDN in front of it (MCP is POST + streaming).

**Capacity (optional variables; defaults in brackets).** Calculations run on worker threads, each holding its own copy of the game
data (~170 MB each; the main process is ~230 MB). `WORKERS` [2] sets how many run at once. Slow tools (`optimize_stats`,
`optimize_talismans`) may use at most `WORKERS − 1` of them, so one worker always stays free for quick calls. `MAX_QUEUE` [64] calls may
wait, each for up to `QUEUE_WAIT_MS` [15000] (slow tools wait at most twice that); past either limit the caller gets "busy, try again".
`JOB_TIMEOUT_MS` [60000] stops a single calculation and replaces its worker. Build sessions: `MAX_SESSIONS` [500],
`SESSION_IDLE_MINUTES` [15], `SESSION_MAX_HOURS` [6]. A variable that isn't set uses its default; Railway lists only the ones you add.

### Claude (web/desktop) — remote MCP server
Add a **custom connector** (remote MCP server) in Claude's settings (currently Settings → Connectors → Add custom connector),
URL `${PUBLIC_URL}/mcp`, no authentication. Enable it in a chat from the tools menu.

### ChatGPT — remote MCP server
In ChatGPT's **developer mode** (Settings → Apps & Connectors → Advanced → Developer mode at the time of writing), create a new
app/connector pointing at the remote MCP server URL `${PUBLIC_URL}/mcp`, authentication **none**. Then enable it in a chat.
Menu names in both products change often; what matters is "remote MCP server", the `/mcp` URL and "no auth".

## Discord bot (build uploads)
One-time setup by zer0 (free; no Nitro needed):
1. https://discord.com/developers/applications → **New Application** → name it (e.g. "ER Trade Calc").
2. **Bot** → **Reset Token** → copy it. It's a password: never paste it anywhere but Railway. No privileged intents are needed.
3. **Installation** → Installation Contexts: tick **User Install** and **Guild Install**. Install Link: **Discord Provided Link**.
   Default Install Settings → User Install scopes: `applications.commands`. Guild Install scopes: `applications.commands`, `bot`;
   permissions: Send Messages, Embed Links (for the later status message).
4. Railway → er-trade-calc service → **Variables** → add `DISCORD_TOKEN` = the token. Railway redeploys.
5. `GET /health` should show `"discordBot":"ready"` (or `failed: …` with the reason).
6. `${PUBLIC_URL}/discord` forwards to the install link (built from the bot's application id; `DISCORD_INSTALL_URL` overrides it). Share that
   short link. Opening it → **Add to My Apps**; then `/ertc` works in any DM or server (new global commands can take a few minutes to appear).

Players: `/ertc build upload` opens a form with two required `.json` boxes, their build and their opponent's. Both are checked before
anything is saved (all or nothing; a failure replies with the reason and a **Try again** button). A ladder-illegal build is saved with a
note. Each upload gets a new code and replaces the player's earlier builds. Tools take the code as `code` and fill the player's build
("you": `build`/`buildA`/`attacker`) and the opponent's (`opponent`/`buildB`/`defender`); `"CODE opponent"` picks the opponent's build
for a one-build tool. `/ertc build list`, `/ertc build end`, `/ertc status`.

For a test server only: set `DISCORD_GUILD_ID` to that server's id and the commands appear there at once (and only there).
Railway must run **one replica** (sessions are in memory; `railway.json` sets it).

## Data
- `pnpm data:build` regenerates `packages/data/gen/<patch>/` from a local copy of the source files in `packages/data/raw/emilia/` (not in the repo; checksums verified first). The committed `gen/` data works without it.
- `pnpm report:prototype` compares the engine with `fixtures/golden/prototype.json` (prototype expectations, report only). That file is a
  local-only kickoff file (gitignored), so in a fresh clone the command just says it is absent.
