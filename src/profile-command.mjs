import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const CALLBACK_NAMESPACE = "claude_profile";

export function resolveProfilesFile(env = process.env) {
  return env.CLAUDE_PROFILES_FILE ||
    join(env.HOME || homedir(), ".openclaw", "claude-profiles.json");
}

export async function readProfiles(file) {
  const config = JSON.parse(await readFile(file, "utf8"));
  if (!config.profiles || typeof config.profiles !== "object" || Array.isArray(config.profiles)) {
    throw new Error("claude-profiles.json has no profiles object");
  }
  const names = Object.keys(config.profiles);
  if (names.length === 0) throw new Error("claude-profiles.json has no profiles");
  if (!names.includes(config.active)) throw new Error("claude-profiles.json has no valid active profile");
  return config;
}

export async function setActiveProfile(file, name) {
  const config = await readProfiles(file);
  if (!Object.hasOwn(config.profiles, name)) throw new Error(`Unknown Claude profile: ${name}`);
  config.active = name;
  const mode = (await stat(file)).mode;
  const temporary = join(dirname(file), `.claude-profiles.${process.pid}.${Date.now()}.json`);
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode });
  await rename(temporary, file);
  return config;
}

function formatReset(resetAt) {
  if (!Number.isFinite(resetAt)) return "reset unknown";
  return `resets ${new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(resetAt))}`;
}

export function formatUsage(name, snapshot) {
  if (snapshot?.error) return `${name}\nUnavailable — ${snapshot.error}`;
  const lines = (snapshot?.windows || []).map((window) => {
    const remaining = Math.max(0, Math.min(100, 100 - Number(window.usedPercent || 0)));
    return `• ${window.label}: ${Math.round(remaining)}% left · ${formatReset(window.resetAt)}`;
  });
  for (const bill of snapshot?.billing || []) {
    if (bill.type === "budget") {
      lines.push(`• Extra Usage: ${bill.used.toFixed(2)} / ${bill.limit.toFixed(2)} ${bill.unit}`);
    }
  }
  return `${name}${lines.length ? `\n${lines.join("\n")}` : "\nNo usage windows returned"}`;
}

function usageError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("scope requirement user:profile")) {
    return "live quota unavailable for Claude setup-token credentials (requires user:profile)";
  }
  if (message.includes("HTTP 429")) return "usage check rate-limited; try again later";
  return message;
}

function callbackButton(label, value, style = "secondary") {
  return { label, action: { type: "callback", value: `${CALLBACK_NAMESPACE}:${value}` }, style };
}

function commandPayload(text, buttons) {
  return {
    text,
    presentationTextMode: "fallback",
    presentation: {
      blocks: [
        { type: "text", text },
        { type: "buttons", buttons },
      ],
    },
  };
}

function formatAllUsage(names, snapshots) {
  const errors = snapshots.map((snapshot) => snapshot?.error).filter(Boolean);
  if (errors.length === snapshots.length) {
    const profileList = names.join(" · ");
    if (errors.some((error) => error.includes("setup-token credentials"))) {
      return [
        "📊 Claude usage",
        "",
        "Live quota is unavailable for these profiles:",
        profileList,
        "",
        "Claude setup-tokens allow inference, but Anthropic requires the user:profile scope for usage reports.",
      ].join("\n");
    }
    if (errors.every((error) => error.includes("rate-limited"))) {
      return [
        "📊 Claude usage",
        "",
        "Anthropic's usage endpoint is temporarily rate-limited.",
        "Try again later.",
        "",
        `Profiles: ${profileList}`,
      ].join("\n");
    }
  }
  return `📊 Claude usage\n\n${names.map((name, index) => formatUsage(name, snapshots[index])).join("\n\n")}`;
}

async function usageForProfile(config, name, env, fetchUsage) {
  const envName = config.profiles[name]?.env_var;
  const token = typeof envName === "string" ? env[envName] : undefined;
  if (!token) return { error: `credential ${envName || "not configured"} is unavailable` };
  try {
    const snapshot = await fetchUsage(token, 10_000, globalThis.fetch);
    return snapshot?.error ? { ...snapshot, error: usageError(snapshot.error) } : snapshot;
  } catch (error) {
    return { error: usageError(error) };
  }
}

export function createClaudeProfileCommand(options = {}) {
  const env = options.env || process.env;
  const file = options.profilesFile || resolveProfilesFile(env);
  const fetchUsage = options.fetchUsage || (async (...args) => {
    const { fetchClaudeUsage } = await import("openclaw/plugin-sdk/provider-usage");
    return fetchClaudeUsage(...args);
  });

  const mainButtons = () => [
    callbackButton("🔄 Rotate", "rotate", "primary"),
    callbackButton("📊 Usage", "usage", "secondary"),
  ];

  async function renderActive() {
    const config = await readProfiles(file);
    return commandPayload(
      `☁️ Claude profile\nActive: ${config.active}`,
      mainButtons(),
    );
  }

  async function renderAllUsage() {
    const config = await readProfiles(file);
    const names = Object.keys(config.profiles);
    const snapshots = await Promise.all(names.map((name) => usageForProfile(config, name, env, fetchUsage)));
    return commandPayload(
      formatAllUsage(names, snapshots),
      [callbackButton("🔄 Rotate", "rotate", "primary")],
    );
  }

  async function renderRotate() {
    const config = await readProfiles(file);
    const buttons = Object.keys(config.profiles).map((name) =>
      callbackButton(name === config.active ? `✓ ${name}` : name, `set:${encodeURIComponent(name)}`, name === config.active ? "success" : "secondary"),
    );
    return commandPayload(`🔄 Choose active Claude profile\nCurrent: ${config.active}`, buttons);
  }

  async function handleCallback(ctx) {
    const payload = ctx.callback?.payload || "";
    let result;
    if (payload === "usage") result = await renderAllUsage();
    else if (payload === "rotate") result = await renderRotate();
    else if (payload.startsWith("set:")) {
      const name = decodeURIComponent(payload.slice(4));
      await setActiveProfile(file, name);
      result = await renderActive();
    } else {
      await ctx.respond.clearButtons();
      return { handled: true };
    }
    await ctx.respond.editMessage(result);
    return { handled: true };
  }

  return {
    command: {
      name: "claude_profile",
      description: "Show or change the active Claude account profile",
      acceptsArgs: false,
      async handler() {
        try {
          return await renderActive();
        } catch (error) {
          return { text: `Claude profile error: ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    },
    interactive: {
      channel: "telegram",
      namespace: CALLBACK_NAMESPACE,
      async handler(ctx) {
        try {
          return await handleCallback(ctx);
        } catch (error) {
          await ctx.respond.editMessage({
            text: `Claude profile error: ${error instanceof Error ? error.message : String(error)}`,
          });
          return { handled: true };
        }
      },
    },
  };
}
