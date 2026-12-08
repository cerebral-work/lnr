import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { LinearClient } from "@linear/sdk";

const root = join(import.meta.dir, "..");
// Read-only live tests, opt-in via LNR_LIVE_CONTRACT_KEY. The children are subprocesses, so the in-process
// fetch guard in test/setup.ts does not cover them. Their safety comes from the preload deleting
// LINEAR_API_KEY and from the key being passed (as runLive) only under the opt-in.
const KEY = process.env.LNR_LIVE_CONTRACT_KEY;
// Live network calls and cold child CLI startups: bun's 5 s default timeout is too tight.
const CLI_TIMEOUT_MS = 15_000;
const LIVE_TIMEOUT_MS = 30_000;
const live = (name: string, fn: () => Promise<void>) => test.skipIf(!KEY)(name, fn, LIVE_TIMEOUT_MS);

async function runCli(args: string[], envOverrides: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "src/index.ts", ...args], {
    cwd: root,
    env: { ...process.env, ...envOverrides },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

const runLive = (args: string[]) => runCli(args, { LINEAR_API_KEY: KEY as string });

interface LiveProjectSample {
  id: string;
  name: string;
  slugId: string;
  milestoneCount: number;
}

let cachedProjectsPromise: Promise<LiveProjectSample[]> | null = null;

function getLiveProjects(): Promise<LiveProjectSample[]> {
  if (!cachedProjectsPromise) {
    cachedProjectsPromise = (async () => {
      const client = new LinearClient({ apiKey: KEY as string });
      const conn = await client.projects({ first: 25 });
      const counts = new Map<string, number>();
      for (const p of conn.nodes) {
        const key = p.name.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const uniqueNodes = conn.nodes.filter((p) => (counts.get(p.name.toLowerCase()) ?? 0) === 1);
      const candidates = uniqueNodes.length > 0 ? uniqueNodes : conn.nodes;
      const samples: LiveProjectSample[] = [];
      for (const p of candidates.slice(0, 10)) {
        const ms = await p.projectMilestones({ first: 10 });
        samples.push({
          id: p.id,
          name: p.name,
          slugId: p.slugId,
          milestoneCount: ms.nodes.length,
        });
      }
      if (samples.length === 0) {
        throw new Error("expected at least one accessible Linear project for live contract test");
      }
      return samples;
    })();
  }
  return cachedProjectsPromise;
}

describe("milestone gap CLI option parsing — CER-2820", () => {
  test(
    "linearctl milestone gap --help shows --project option",
    async () => {
      const { code, stdout, stderr } = await runCli(["milestone", "gap", "--help"]);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toContain("--project <ref>");
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "linearctl milestone gap without --project exits 2 with usage error",
    async () => {
      const { code, stderr } = await runCli(["milestone", "gap"]);
      expect(code).toBe(2);
      expect(stderr).toContain("milestone gap needs --project <ref>");
    },
    CLI_TIMEOUT_MS,
  );

  live("linearctl milestone gap --project <name> returns coverage report (exit 0)", async () => {
    const [sample] = await getLiveProjects();
    const { code, stdout, stderr } = await runLive(["milestone", "gap", "--project", sample.name, "--json"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.project).toBe(sample.name);
    expect(Array.isArray(parsed.emptyMilestones)).toBe(true);
    expect(Array.isArray(parsed.unassignedIssues)).toBe(true);
    expect(Array.isArray(parsed.docSectionGaps)).toBe(true);
  });

  live("linearctl milestone --project <name> gap returns coverage report (exit 0)", async () => {
    const [sample] = await getLiveProjects();
    const { code, stdout, stderr } = await runLive(["milestone", "--project", sample.name, "gap", "--json"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.project).toBe(sample.name);
    expect(Array.isArray(parsed.emptyMilestones)).toBe(true);
  });

  live("linearctl milestone gap --project <uuid> returns coverage report for project with milestones", async () => {
    const projects = await getLiveProjects();
    const target = projects.find((p) => p.milestoneCount > 0) ?? projects[0];
    const { code, stdout, stderr } = await runLive(["milestone", "gap", "--project", target.id, "--json"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.project).toBe(target.name);
    expect(Array.isArray(parsed.emptyMilestones)).toBe(true);
  });

  live("linearctl milestone gap --project <slugId> returns coverage report", async () => {
    const [sample] = await getLiveProjects();
    const { code, stdout, stderr } = await runLive(["milestone", "gap", "--project", sample.slugId, "--json"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.project).toBe(sample.name);
  });

  live("linearctl milestone gap reports zero milestones project without erroring", async () => {
    const projects = await getLiveProjects();
    const target = projects.find((p) => p.milestoneCount === 0) ?? projects[0];
    const { code, stdout, stderr } = await runLive(["milestone", "gap", "--project", target.id, "--json"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.project).toBe(target.name);
    if (target.milestoneCount === 0) {
      expect(parsed.emptyMilestones).toEqual([]);
    } else {
      expect(Array.isArray(parsed.emptyMilestones)).toBe(true);
    }
  });
});
