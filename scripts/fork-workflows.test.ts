import { expect, test } from "bun:test";

interface WorkflowStep {
  env?: Record<string, string>;
  run?: string;
  uses?: string;
}

interface Workflow {
  env?: Record<string, string>;
  jobs: Record<
    string,
    { env?: Record<string, string>; if?: string; needs?: string | string[]; steps?: WorkflowStep[] }
  >;
}

const workflows = new URL("../.github/workflows/", import.meta.url);

async function workflow(file: string) {
  return Bun.YAML.parse(await Bun.file(new URL(file, workflows)).text()) as Workflow;
}

test("every workflow that invokes Expo or EAS disables CLI analytics", async () => {
  const disabled = { EXPO_NO_TELEMETRY: "1", DISABLE_EAS_ANALYTICS: "1" };
  const checked: string[] = [];
  for await (const file of new Bun.Glob("*.{yml,yaml}").scan(workflows.pathname)) {
    const { env, jobs } = await workflow(file);
    for (const [jobName, job] of Object.entries(jobs)) {
      for (const step of job.steps ?? []) {
        const command = /(?:^|[\s;&|])(?:expo|eas)\s+[a-z][\w:-]*/m;
        if (!command.test(step.run ?? "") && !step.uses?.startsWith("expo/expo-github-action@")) continue;
        for (const [name, value] of Object.entries(disabled)) {
          expect(env?.[name], `${file}: top-level env must set ${name} to "${value}"`).toBe(value);
        }
        expect({ ...env, ...job.env, ...step.env }, `${file}:${jobName}`).toMatchObject(disabled);
        checked.push(file);
      }
    }
  }
  expect(checked).toEqual(expect.arrayContaining(["android.yml", "ios.yml", "phone.yml", "mobile.yml", "ci.yml"]));
});

test("the fork cannot publish to the upstream image registry", async () => {
  const upstream = await workflow("ci.yml");
  const fork = await workflow("fork-images.yml");
  expect(upstream.jobs.build?.if).toMatch(/github\.repository == 'agentes-chat\/agentes-chat' &&/);
  expect(upstream.jobs.publish?.needs).toBe("build");
  expect(upstream.jobs.publish?.if).toContain("needs.build.result == 'success'");
  expect(fork.jobs.build?.if).toContain("github.repository_id == '1489106687'");
  expect(fork.env).toMatchObject({
    APP_IMAGE: "ghcr.io/educup/agentes",
    BACKUP_IMAGE: "ghcr.io/educup/agentes-backup",
  });
});
