import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeProfileCommand } from "../src/profile-command.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "claude-profile-command-"));
  const file = join(dir, "profiles.json");
  writeFileSync(file, `${JSON.stringify({
    active: "personal",
    profiles: {
      personal: { env_var: "TOKEN_PERSONAL" },
      qa: { env_var: "TOKEN_QA" },
    },
  }, null, 2)}\n`);
  const calls = [];
  const profileCommand = createClaudeProfileCommand({
    profilesFile: file,
    env: { TOKEN_PERSONAL: "personal-token", TOKEN_QA: "qa-token" },
    async fetchUsage(token, timeoutMs, fetchFn) {
      calls.push({ token, timeoutMs, fetchFn });
      return {
        windows: [{ label: "5h", usedPercent: token === "personal-token" ? 25 : 60, resetAt: 1_800_000_000_000 }],
      };
    },
  });
  return { dir, file, calls, profileCommand };
}

function callbackContext(payload) {
  const edits = [];
  return {
    edits,
    ctx: {
      callback: { payload },
      respond: {
        async editMessage(value) { edits.push(value); },
        async clearButtons() {},
      },
    },
  };
}

test("bare command shows active profile and rotate/usage buttons without a quota request", async () => {
  const f = fixture();
  try {
    const result = await f.profileCommand.command.handler();
    assert.equal(result.text, "☁️ Claude profile\nActive: personal");
    assert.doesNotMatch(result.text, /\*\*/);
    assert.equal(f.calls.length, 0);
    const buttons = result.presentation.blocks[1].buttons;
    assert.deepEqual(buttons.map((button) => button.label), ["🔄 Rotate", "📊 Usage"]);
    assert.deepEqual(buttons.map((button) => button.action.value), ["claude_profile:rotate", "claude_profile:usage"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("usage callback fetches and displays all profiles concurrently", async () => {
  const f = fixture();
  try {
    const { ctx, edits } = callbackContext("usage");
    assert.deepEqual(await f.profileCommand.interactive.handler(ctx), { handled: true });
    assert.equal(edits.length, 1);
    assert.match(edits[0].text, /personal[\s\S]*75% left/);
    assert.match(edits[0].text, /qa[\s\S]*40% left/);
    assert.doesNotMatch(edits[0].text, /\*\*/);
    assert.deepEqual(new Set(f.calls.map((call) => call.token)), new Set(["personal-token", "qa-token"]));
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("rotate callback lists file profiles and selection atomically changes active", async () => {
  const f = fixture();
  try {
    const rotate = callbackContext("rotate");
    await f.profileCommand.interactive.handler(rotate.ctx);
    assert.deepEqual(
      rotate.edits[0].presentation.blocks[1].buttons.map((button) => button.label),
      ["✓ personal", "qa"],
    );
    const select = callbackContext("set:qa");
    await f.profileCommand.interactive.handler(select.ctx);
    assert.equal(JSON.parse(readFileSync(f.file, "utf8")).active, "qa");
    assert.equal(select.edits[0].text, "☁️ Claude profile\nActive: qa");
    assert.equal(f.calls.length, 0);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("usage callback explains setup-token scope failures without raw HTTP noise", async () => {
  const f = fixture();
  try {
    const profileCommand = createClaudeProfileCommand({
      profilesFile: f.file,
      env: { TOKEN_PERSONAL: "personal-token", TOKEN_QA: "qa-token" },
      async fetchUsage() {
        return { error: "HTTP 403: OAuth token does not meet scope requirement user:profile" };
      },
    });
    const { ctx, edits } = callbackContext("usage");
    await profileCommand.interactive.handler(ctx);
    assert.match(edits[0].text, /Live quota is unavailable for these profiles/);
    assert.match(edits[0].text, /personal · qa/);
    assert.match(edits[0].text, /setup-tokens allow inference/);
    assert.doesNotMatch(edits[0].text, /HTTP 403/);
    assert.doesNotMatch(edits[0].text, /\*\*/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("missing profile credential is reported without exposing tokens", async () => {
  const f = fixture();
  try {
    const profileCommand = createClaudeProfileCommand({
      profilesFile: f.file,
      env: { TOKEN_PERSONAL: "personal-token" },
      async fetchUsage() { throw new Error("should not fetch"); },
    });
    const { ctx, edits } = callbackContext("usage");
    await profileCommand.interactive.handler(ctx);
    assert.match(edits[0].text, /qa\nUnavailable — credential TOKEN_QA is unavailable/);
    assert.doesNotMatch(edits[0].text, /personal-token/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
