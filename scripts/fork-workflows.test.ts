import { expect, test } from "bun:test";

interface Workflow {
  env?: Record<string, string>;
  jobs: Record<string, { env?: Record<string, string>; if?: string; needs?: string | string[] }>;
}

async function workflow(name: string) {
  return Bun.YAML.parse(
    await Bun.file(new URL(`../.github/workflows/${name}.yml`, import.meta.url)).text(),
  ) as Workflow;
}

test("the EAS build job disables CLI analytics before it starts", async () => {
  const { jobs } = await workflow("mobile");
  expect(jobs.build?.env).toMatchObject({ EXPO_NO_TELEMETRY: "1", DISABLE_EAS_ANALYTICS: "1" });
});

test("the fork cannot publish to the upstream image registry", async () => {
  const upstream = await workflow("ci");
  const fork = await workflow("fork-images");
  expect(upstream.jobs.build?.if).toMatch(/github\.repository == 'agentes-chat\/agentes-chat' &&/);
  expect(upstream.jobs.publish?.needs).toBe("build");
  expect(upstream.jobs.publish?.if).toContain("needs.build.result == 'success'");
  expect(fork.env).toMatchObject({
    APP_IMAGE: "ghcr.io/educup/agentes",
    BACKUP_IMAGE: "ghcr.io/educup/agentes-backup",
  });
});
