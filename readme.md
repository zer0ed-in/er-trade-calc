# er-trade-calc

Elden Ring PvP trade calculator for the ERPvP ladder ruleset (PC, patch 1.17).
Two builds in → damage both ways, poise outcome, trade verdict, hits to kill, with a step-by-step breakdown.
Through the MCP server your own AI can also plan builds: armour searches, equip load, stat splits, infusions, talismans, frame data.

## Quick start
```bash
corepack enable && pnpm install
pnpm test
pnpm -s ertc trade str.json dex.json --a "2h R1 1" --b "2h R1 1" --breakdown
```
Builds are exports from Emilia's ER Build Planner ("Export and save"). Commands, the MCP server (Claude Code, Claude, ChatGPT) and hosting:
[docs/setup.md](docs/setup.md).

## Using it with your AI (MCP)
1. Add ER Trade Calc to your Discord account: open <https://er-trade-calc-production.up.railway.app/discord> → **Add to My Apps**.
   `/ertc` then works in any server or DM you can type in; its replies are private.
2. Run `/ertc build upload`. A form asks for two planner exports (Emilia's planner → "Export and save"): **your build** and **your
   opponent's**. The bot checks both and replies privately with a code, e.g. `K7QX-92MD`.
3. Connect your AI app to the hosted server as a remote MCP server: `https://er-trade-calc-production.up.railway.app/mcp` (no login).
4. Tell your AI "use er-trade-calc code K7QX-92MD" and ask in plain words ("which armour gives me the most strike negation and still
   medium-rolls with Great-Jar's?"). Builds are deleted after 15 minutes without use; a new upload replaces both.
5. To try changes ("+5 dex, −5 vigor"), just ask. Each change is saved as a new version under the same code (`K7QX-92MD you v2`,
   `v3` …); the code always means the latest, and you can go back to any version ("start again from v1"). The hosted server only
   accepts builds by code, so your AI never works from a copy that drifted from what you uploaded.
6. Ask what you (or your opponent) own: "which weapons in my inventory need less str than my Nagakiba?" The AI gets each weapon once
   with how many copies you have and its requirements, never your inventory grid.

Other commands: `/ertc build list` (your code and builds), `/ertc build end` (delete them now), `/ertc status`.

Your AI sees the full list of tools, with descriptions, when it connects.

Use a large, current model. Apps that can connect to a remote MCP server (checked against public docs, November 2026; not all tested by us):
- **Claude** (web, desktop, Claude Code) — custom connector.
- **ChatGPT** — developer mode → connectors (web).
- **Gemini** — custom connected apps where available (personal accounts in some regions; Gemini Enterprise).
- **Grok** — "bring your own MCP" on paid plans.
- **Open models** (DeepSeek, Kimi K2, Llama and others) — through an MCP-capable client such as Cursor or Codex; their own chat
  apps don't connect to remote MCP servers as far as we know.

Small models: at your own risk. If your AI uses the tools badly, add custom instructions or switch models.

## What you can trust
- Numbers checked against the planner are golden tests that must pass exactly (`fixtures/golden/`).
- Anything that depends on an unconfirmed assumption says so: every result lists the assumption IDs it used (`ertc assumptions`).
- Where the data can't answer (e.g. a skill hit with no scaling data), the result is **unknown**, never a guess.
- Skill projectile damage (Storm Blade's wind, Sacred Blade's wave…, assumption A3) is checked in-game (2026-11-14); the few hits
  that are still off are listed in `docs/public/formulas.md` section 3. Normal attacks and weapon swings are planner- and in-game-checked.

## Credits
Data: Emilia (sovietspaceship) — [ER Build Planner](https://er-build-planner.nyasu.business) & [Frame Data Explorer](https://er-frame-data.nyasu.business).
AR calculation based on Tom Clark's [elden-ring-weapon-calculator](https://github.com/ThomasJClark/elden-ring-weapon-calculator) (MIT).
Param field definitions: [soulsmods/Paramdex](https://github.com/soulsmods/Paramdex) and [Smithbox](https://github.com/vawser/Smithbox).
Game file (regulation.bin 1.17.3): TKGP's [ER Regulation Archive](https://www.nexusmods.com/eldenring/mods/4262).
