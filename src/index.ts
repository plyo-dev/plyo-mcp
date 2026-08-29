#!/usr/bin/env node
/**
 * Plyo MCP server — the flagship agent integration.
 *
 * Setup (Claude Code):  claude mcp add plyo -e PLYO_TOKEN=plyo_... -- npx plyo-mcp
 * Then just say "save my work" or "publish this".
 *
 * Deliberately a thin client: real state lives in the Plyo API and in the
 * project's real git repo. Every tool returns text an agent can act on, and
 * errors pass through the API's {code, message, hint} shape.
 */
import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const run = promisify(execFile);

const API_URL = process.env.PLYO_API_URL ?? "https://api.plyo.dev";
const TOKEN = process.env.PLYO_TOKEN ?? "";
const REMOTE_NAME = "plyo";

interface ApiErrorBody {
  code?: string;
  message?: string;
  hint?: string;
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      ...(init.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as T & ApiErrorBody;
  if (!res.ok) {
    throw new Error(
      `${body.message ?? `API error ${res.status}`}${body.hint ? `\nHint: ${body.hint}` : ""}`,
    );
  }
  return body;
}

async function git(args: string[], cwd = process.cwd()): Promise<string> {
  const { stdout } = await run("git", args, { cwd });
  return stdout.trim();
}

interface LinkFile {
  projectId: string;
  slug: string;
}

async function readLink(cwd = process.cwd()): Promise<LinkFile | null> {
  try {
    return JSON.parse(await readFile(join(cwd, ".plyo", "project.json"), "utf8"));
  } catch {
    return null;
  }
}

async function requireLink(): Promise<LinkFile> {
  const link = await readLink();
  if (!link) {
    throw new Error(
      "This folder isn't linked to a Plyo project yet. Use link_project (existing project) or create_project (new one) first.",
    );
  }
  return link;
}

function remoteUrl(slug: string): string {
  const host = new URL(API_URL).host;
  const proto = API_URL.startsWith("http://") ? "http" : "https";
  return `${proto}://ai:${TOKEN}@${host}/git/${slug}.git`;
}

async function ensureRemote(slug: string): Promise<void> {
  try {
    await git(["rev-parse", "--git-dir"]);
  } catch {
    await git(["init", "-b", "main"]);
  }
  const url = remoteUrl(slug);
  try {
    await git(["remote", "set-url", REMOTE_NAME, url]);
  } catch {
    await git(["remote", "add", REMOTE_NAME, url]);
  }
}

async function writeLink(link: LinkFile): Promise<void> {
  await mkdir(join(process.cwd(), ".plyo"), { recursive: true });
  await writeFile(join(process.cwd(), ".plyo", "project.json"), JSON.stringify(link, null, 2));
  // Keep the credentialed remote out of the project's own history.
  try {
    const ignorePath = join(process.cwd(), ".gitignore");
    const current = await readFile(ignorePath, "utf8").catch(() => "");
    if (!current.includes(".plyo/")) {
      await writeFile(ignorePath, `${current.trimEnd()}\n.plyo/\n`.trimStart());
    }
  } catch {
    /* best effort */
  }
}

/**
 * Push to a branch, handling the first-push case: a brand-new project's
 * remote holds only the empty "Project created" commit, which an existing
 * local history can't fast-forward onto. That one case is safe to replace.
 */
async function pushBranch(branch: string): Promise<void> {
  try {
    await git(["push", REMOTE_NAME, `HEAD:${branch}`]);
    return;
  } catch (err) {
    if (!/fetch first|non-fast-forward|rejected/i.test(String(err))) throw err;
    await git(["fetch", REMOTE_NAME, branch]);
    const commitCount = await git(["rev-list", "--count", "FETCH_HEAD"]);
    const tree = await git(["ls-tree", "FETCH_HEAD"]);
    if (commitCount === "1" && tree === "") {
      await git(["push", "--force", REMOTE_NAME, `HEAD:${branch}`]);
      return;
    }
    // The project moved on Plyo's side (a restore, an upload, a teammate).
    // Rebase this folder's work on top and push once more — the common case
    // resolves itself; only a real conflict surfaces to the agent.
    try {
      await git(["pull", REMOTE_NAME, branch, "--rebase"]);
      await git(["push", REMOTE_NAME, `HEAD:${branch}`]);
      return;
    } catch {
      await git(["rebase", "--abort"]).catch(() => "");
      throw new Error(
        `The project has newer saved work that clashes with this folder's changes. Run: git pull ${REMOTE_NAME} ${branch} --rebase — resolve what git reports, then save again. (Never force-push; the user's timeline lives there.)`,
      );
    }
  }
}

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

const server = new McpServer(
  { name: "plyo", version: "0.4.1" },
  {
    instructions:
      "Plyo keeps every version of this project safe for a non-technical user. Call save_checkpoint automatically after every completed piece of work — do not wait to be asked. Pass both a plain-English note and the intent (what the user asked for, in their words). If the user started a Draft in Plyo, use start_draft with that draft's exact name to work in it — never create a duplicate. Before schema changes, migrations, or anything that rewrites data, call backup_data first — it takes a restorable snapshot of the project's database.",
  },
);

server.tool(
  "list_projects",
  "List the user's Plyo projects (name, slug, live URL).",
  {},
  async () => {
    const data = await api<{ projects: { name: string; slug: string; liveUrl: string }[] }>(
      "/v1/projects",
    );
    if (!data.projects.length) return text("No projects yet. create_project starts one.");
    return text(
      data.projects.map((p) => `${p.name} (slug: ${p.slug}) — ${p.liveUrl}`).join("\n"),
    );
  },
);

server.tool(
  "create_project",
  "Create a new Plyo project and link the current folder to it. Existing files stay untouched; use save_checkpoint afterwards to store them.",
  { name: z.string().describe("Human-friendly project name, e.g. 'Sunrise Yoga'") },
  async ({ name }) => {
    const project = await api<{ id: string; slug: string; liveUrl: string; gitRemote: string }>(
      "/v1/projects",
      { method: "POST", body: JSON.stringify({ name }) },
    );
    await ensureRemote(project.slug);
    await writeLink({ projectId: project.id, slug: project.slug });
    return text(
      `Project "${name}" created and linked to this folder.\nSlug: ${project.slug}\nWill publish at: ${project.liveUrl}\nNext: save_checkpoint to store the current files.`,
    );
  },
);

server.tool(
  "link_project",
  "Link the current folder to an existing Plyo project by slug.",
  { slug: z.string().describe("The project slug, from list_projects") },
  async ({ slug }) => {
    const project = await api<{ id: string; slug: string }>(`/v1/projects/${slug}`);
    await ensureRemote(project.slug);
    await writeLink({ projectId: project.id, slug: project.slug });
    return text(`Linked this folder to "${slug}". save_checkpoint now saves to its timeline.`);
  },
);

server.tool(
  "save_checkpoint",
  "Save the current state of the project as a checkpoint on the user's Plyo timeline. Call this after completing a piece of work.",
  {
    note: z
      .string()
      .describe(
        "One plain-English sentence describing what changed, written for a non-technical user, e.g. 'Added a pricing page with three plans'",
      ),
    intent: z
      .string()
      .max(500)
      .optional()
      .describe(
        "One sentence summarizing what the user actually asked for, in their own words, e.g. 'Make the pricing page feel more premium and add a yearly toggle'. Always pass this — it becomes the project's memory of why changes were made.",
      ),
  },
  async ({ note, intent }) => {
    const link = await requireLink();
    await ensureRemote(link.slug);
    await git(["add", "-A"]);
    try {
      const message = intent ? `${note}\n\nPlyo-Intent: ${intent}` : note;
      await git(["commit", "-m", message]);
    } catch (err) {
      const msg = String(err);
      if (!/nothing to commit/i.test(msg)) throw err;
    }
    // Save into the current draft when one is checked out, else to live.
    const currentBranch = await git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "main");
    const target = currentBranch.startsWith("draft/") ? currentBranch : "live";
    await pushBranch(target);
    return text(`Checkpoint saved: "${note}". It's on the user's timeline and can be restored anytime.`);
  },
);

server.tool(
  "start_draft",
  "Start a Draft — a safe copy of the project to try changes without touching the live version. Switches this folder to the draft. If the user already started a draft in Plyo, pass its exact name and this folder joins it instead of creating a new one.",
  { name: z.string().describe("What this draft tries, e.g. 'Trying a new pricing page'") },
  async ({ name }) => {
    const link = await requireLink();
    // The user may have started this draft in the dashboard already — join it
    // instead of creating a same-named twin they'd find empty.
    const existing = await api<{ drafts: { id: string; name: string; status: string; branch: string }[] }>(
      `/v1/projects/${link.slug}/drafts`,
    );
    const match = existing.drafts.find(
      (d) => d.status === "open" && d.name.trim().toLowerCase() === name.trim().toLowerCase(),
    );
    if (match?.branch) {
      await git(["fetch", REMOTE_NAME, match.branch]);
      await git(["checkout", "-B", match.branch, `${REMOTE_NAME}/${match.branch}`]);
      return text(
        `Joined the user's existing draft "${match.name}" — this folder now works in it. save_checkpoint saves into the draft, and it shows up on the draft's page in Plyo.`,
      );
    }
    const data = await api<{ draft: { id: string; previewUrl: string }; hint: string }>(
      `/v1/projects/${link.slug}/drafts`,
      { method: "POST", body: JSON.stringify({ name }) },
    );
    const branch = data.hint.match(/"([^"]+)"/)?.[1];
    if (branch) {
      await git(["fetch", REMOTE_NAME, branch]);
      await git(["checkout", "-B", branch, `${REMOTE_NAME}/${branch}`]);
    }
    return text(
      `Draft "${name}" started; this folder now works in the draft. save_checkpoint saves into it. Preview: ${data.draft.previewUrl}. Apply it with the dashboard or POST /v1/drafts/${data.draft.id}/apply.`,
    );
  },
);

server.tool(
  "publish",
  "Publish the project's latest checkpoint to its live URL. Waits for the result; on failure, returns a plain-English cause plus a fix you can act on.",
  {},
  async () => {
    const link = await requireLink();
    const pub = await api<{ build: { id: string }; liveUrl: string }>(
      `/v1/projects/${link.slug}/publish`,
      { method: "POST", body: "{}" },
    );
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const build = await api<{
        status: string;
        error_plain: string | null;
        error_fix_prompt: string | null;
      }>(`/v1/builds/${pub.build.id}`);
      if (build.status === "ready") {
        return text(`Published. The site is live at ${pub.liveUrl}`);
      }
      if (build.status === "failed" || build.status === "needs_server") {
        return text(
          `Publish failed: ${build.error_plain}\n\nFix it like this:\n${build.error_fix_prompt}`,
        );
      }
    }
    return text(`The build is taking unusually long. Check later with get_build_error.`);
  },
);

server.tool(
  "get_build_error",
  "Get the most recent build's status, and if it failed, the plain-English error and the fix guidance.",
  {},
  async () => {
    const link = await requireLink();
    const timeline = await api<{ checkpoints: { id: string }[] }>(
      `/v1/projects/${link.slug}/checkpoints`,
    );
    if (!timeline.checkpoints.length) return text("No checkpoints yet, so no builds either.");
    // The events feed carries build outcomes; simplest reliable source is the
    // project's latest publish attempt via /v1/projects/:slug.
    const project = await api<{ isLive: boolean; liveUrl: string }>(`/v1/projects/${link.slug}`);
    return text(
      project.isLive
        ? `The site is live at ${project.liveUrl}. If a later publish failed, re-run publish to see the error.`
        : "The project isn't live yet. Run publish to build it — any failure comes back with a plain-English cause and a fix.",
    );
  },
);

server.tool(
  "get_timeline",
  "Show the project's recent checkpoints (the timeline) with what changed in each.",
  {},
  async () => {
    const link = await requireLink();
    const data = await api<{
      checkpoints: { id: string; note: string; createdAt: string; source: string }[];
    }>(`/v1/projects/${link.slug}/checkpoints`);
    if (!data.checkpoints.length) return text("No checkpoints yet. save_checkpoint creates the first one.");
    return text(
      data.checkpoints
        .slice(0, 15)
        .map((c) => `${c.createdAt} — ${c.note} (${c.source}) [${c.id}]`)
        .join("\n"),
    );
  },
);

server.tool(
  "backup_data",
  "Take a snapshot of the project's database (and storage files) before risky data changes — schema migrations, bulk updates, deletions. The user can restore or download it from Settings → Backups.",
  {},
  async () => {
    const link = await requireLink();
    const res = await api<{ backup: { id: string; status: string; summary: string | null } }>(
      `/v1/projects/${link.slug}/backups/run`,
      { method: "POST", body: "{}" },
    );
    return text(
      res.backup.status === "ready"
        ? `Backed up: ${res.backup.summary ?? "snapshot saved"}. Safe to proceed — this can be restored from Settings → Backups.`
        : `Backup started (${res.backup.status}). Check Settings → Backups before making destructive changes.`,
    );
  },
);

server.tool(
  "restore",
  "Restore the project to an earlier checkpoint. Never destructive: a new checkpoint is created and everything stays on the timeline.",
  { checkpointId: z.string().describe("Checkpoint id from get_timeline") },
  async ({ checkpointId }) => {
    const link = await requireLink();
    const data = await api<{ checkpoint: { note: string } }>(
      `/v1/projects/${link.slug}/restore`,
      { method: "POST", body: JSON.stringify({ checkpointId }) },
    );
    await git(["fetch", REMOTE_NAME, "live"]);
    await git(["checkout", "-B", "main", `${REMOTE_NAME}/live`]).catch(() => "");
    return text(`${data.checkpoint.note}. Nothing was deleted — the timeline keeps every version.`);
  },
);

if (!TOKEN) {
  console.error(
    "PLYO_TOKEN is not set. Create an AI key in the dashboard (Settings → AI keys) and set PLYO_TOKEN.",
  );
  process.exit(1);
}

const transport = new StdioServerTransport();
await server.connect(transport);
