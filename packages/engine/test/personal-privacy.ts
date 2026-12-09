import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";

type Compare = (ownerOutput: unknown, thirdPartyOutput: unknown, personalDatum: string) => void;

/** Record the comparison only after both real outputs pass the same check. */
export function provePrivacy(file: string) {
  return (title: string, run: (expectOwnerSeesThirdPartyDoesNot: Compare) => Promise<void>) =>
    test(title, async () => {
      let comparisons = 0;
      await run((ownerOutput, thirdPartyOutput, personalDatum) => {
        expect(personalDatum.length).toBeGreaterThan(0);
        expect(JSON.stringify(ownerOutput) ?? "").toContain(personalDatum);
        expect(JSON.stringify(thirdPartyOutput) ?? "").not.toContain(personalDatum);
        comparisons++;
      });
      expect(comparisons).toBeGreaterThan(0);
      const receipt = process.env.AGENTES_PRIVACY_PROOF_FILE;
      if (receipt) appendFileSync(receipt, `${JSON.stringify({ file, title })}\n`);
    });
}
