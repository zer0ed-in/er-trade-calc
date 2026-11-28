// Discord bot: /ertc build upload | list | end, and /ertc status. Thin wiring: discord.js events → bot-commands.ts (tested without Discord).
// Replies are ephemeral (only the user sees them, files and code included — zer0, 2026-11-27); the uploader shares the code if they want.
// Installable on a user account (commands work in DMs and any server) and in servers.
import {
  ActionRowBuilder, ApplicationIntegrationType, ButtonBuilder, ButtonStyle, Client, Events, FileUploadBuilder, GatewayIntentBits,
  InteractionContextType, LabelBuilder, MessageFlags, ModalBuilder, REST, Routes, SlashCommandBuilder, TextDisplayBuilder,
  type Attachment, type ChatInputCommandInteraction, type ModalSubmitInteraction,
} from "discord.js";
import { loadGameData, loadLadderRuleset } from "@ertc/data";
import { endCommand, listCommand, MAX_UPLOAD_BYTES, statusText, uploadPairCommand, type BotContext, type StatusInfo, type UploadFile } from "./bot-commands.ts";
import type { SessionStore } from "./sessions.ts";

// One prefix for everything (zer0, 2026-11-27: "/build" clashed with SlugBot in shared servers): /ertc build … and /ertc status.
export const command = new SlashCommandBuilder()
  .setName("ertc")
  .setDescription("ER Trade Calc: Elden Ring PvP calculator for your AI")
  .setIntegrationTypes(ApplicationIntegrationType.UserInstall, ApplicationIntegrationType.GuildInstall)
  .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
  .addSubcommandGroup((g) => g.setName("build").setDescription("Your builds for the AI tools")
    .addSubcommand((s) => s.setName("upload").setDescription("Upload your build and your opponent's (planner .json exports). You get a code for your AI."))
    .addSubcommand((s) => s.setName("list").setDescription("Your builds and code"))
    .addSubcommand((s) => s.setName("end").setDescription("Delete your builds now; the code stops working")))
  .addSubcommand((s) => s.setName("status").setDescription("Is the calculator up, and how busy is it?"));

const UPLOAD_MODAL = "ertc-upload";
const RETRY_BUTTON = "ertc-upload-retry";

// The upload form (zer0, 2026-11-28): both files in one window, both required, so the second can't be missed and the chat box (whose
// "+" Discord hides during a slash command) isn't involved. Roles come from the box used: no labels.
export const uploadModal = () => new ModalBuilder()
  .setCustomId(UPLOAD_MODAL)
  .setTitle("Upload two builds")
  .addTextDisplayComponents(new TextDisplayBuilder().setContent(
    "You'll upload **2 planner exports** (.json): **yours** and **your opponent's**. In Emilia's ER Build Planner use *Export and save*."))
  .addLabelComponents(
    new LabelBuilder().setLabel("Your build").setDescription("Your planner export (.json)")
      .setFileUploadComponent(new FileUploadBuilder().setCustomId("you").setMinValues(1).setMaxValues(1).setFileTypes(".json").setRequired(true)),
    new LabelBuilder().setLabel("Opponent's build").setDescription("Your opponent's planner export (.json)")
      .setFileUploadComponent(new FileUploadBuilder().setCustomId("opponent").setMinValues(1).setMaxValues(1).setFileTypes(".json").setRequired(true)),
  );

const retryRow = () => new ActionRowBuilder<ButtonBuilder>().addComponents(
  new ButtonBuilder().setCustomId(RETRY_BUTTON).setLabel("Try again").setStyle(ButtonStyle.Primary));

async function download(file: Attachment): Promise<UploadFile> {
  // Size is checked before downloading (Discord reports it); the file comes from Discord's own CDN.
  const text = file.size <= MAX_UPLOAD_BYTES ? await (await fetch(file.url)).text() : undefined;
  return { ...(text !== undefined && { text }), sizeBytes: file.size, name: file.name };
}

async function onUploadForm(ctx: BotContext, i: ModalSubmitInteraction): Promise<void> {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const you = i.fields.getUploadedFiles("you", true).first();
  const opponent = i.fields.getUploadedFiles("opponent", true).first();
  if (!you || !opponent) {
    await i.editReply({ content: "Both files are needed: your build and your opponent's. Nothing was saved.", components: [retryRow()] });
    return;
  }
  const [youFile, oppFile] = await Promise.all([download(you), download(opponent)]);
  const r = uploadPairCommand(ctx, i.user.id, { you: youFile, opponent: oppFile });
  await i.editReply({ content: r.text, components: r.ok ? [] : [retryRow()] });
}

function onCommand(ctx: BotContext, i: ChatInputCommandInteraction, status: () => StatusInfo): string {
  const owner = i.user.id;
  const group = i.options.getSubcommandGroup(false);
  const sub = i.options.getSubcommand();
  if (!group && sub === "status") return statusText(status());
  if (group !== "build") return "Unknown command.";
  switch (sub) {
    case "list": return listCommand(ctx, owner);
    case "end": return endCommand(ctx, owner);
    default: return "Unknown command.";
  }
}

/**
 * Logs in and registers /ertc. Globally by default (needed for the user-installed app: DMs and any server). With DISCORD_GUILD_ID it
 * registers in that one server instead (shows at once; for testing). `onReady` gets the application id (for the install link).
 */
export async function startBot(opts: { token: string; guildId?: string | undefined; store: SessionStore; status: () => Omit<StatusInfo, "discordPingMs">; onReady?: (applicationId: string) => void }): Promise<void> {
  const ctx: BotContext = { data: loadGameData(), ruleset: loadLadderRuleset(), store: opts.store };
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const status = (): StatusInfo => ({ ...opts.status(), discordPingMs: client.ws.ping });
  client.once(Events.ClientReady, async (c) => {
    const rest = new REST().setToken(opts.token);
    const route = opts.guildId ? Routes.applicationGuildCommands(c.application.id, opts.guildId) : Routes.applicationCommands(c.application.id);
    await rest.put(route, { body: [command.toJSON()] });
    console.log(`Discord bot ready as ${c.user.tag}; /ertc registered ${opts.guildId ? "in one server (testing)" : "globally"}`);
    opts.onReady?.(c.application.id);
  });
  client.on(Events.InteractionCreate, async (i) => {
    try {
      // The form must be the first response to the command or button (no defer before it).
      if (i.isChatInputCommand() && i.commandName === "ertc" && i.options.getSubcommandGroup(false) === "build" && i.options.getSubcommand() === "upload") return await i.showModal(uploadModal());
      if (i.isButton() && i.customId === RETRY_BUTTON) return await i.showModal(uploadModal());
      if (i.isModalSubmit() && i.customId === UPLOAD_MODAL) return await onUploadForm(ctx, i);
      if (i.isChatInputCommand() && i.commandName === "ertc") {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        await i.editReply(onCommand(ctx, i, status));
      }
    } catch (e) {
      console.error("Discord interaction failed:", e); // full error in the log; the player gets a short one
      if (!i.isRepliable()) return;
      const msg = "Something went wrong on our side. Try again in a minute.";
      if (i.deferred || i.replied) await i.editReply({ content: msg, components: [] }).catch(() => {});
      else await i.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  });
  await client.login(opts.token);
}
