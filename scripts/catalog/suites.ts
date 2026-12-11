/**
 * The picture suites: the catalog's stories in Chrome (`web`, the default) and the phone app's screens on an Android
 * emulator (`phone`). Each has its own workflow and manifest artifact, so the two never mix.
 */
export const SUITES = {
  web: {
    workflow: "catalog.yml",
    manifest: "picture-manifest",
    heading: "Pictures",
  },
  phone: {
    workflow: "phone.yml",
    manifest: "phone-picture-manifest",
    heading: "Phone pictures",
  },
} as const;

export type SuiteName = keyof typeof SUITES;
export type Suite = (typeof SUITES)[SuiteName] & { name: SuiteName };

export function suiteOf(name = "web"): Suite {
  if (!Object.hasOwn(SUITES, name)) throw new Error(`--suite ${name}: write web or phone`);
  return { ...SUITES[name as SuiteName], name: name as SuiteName };
}

export const WEB = suiteOf("web");
