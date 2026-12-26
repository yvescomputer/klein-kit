// Generates the macOS helper's copy of the hard-block policy from
// packages/computer/assets/macos-policy.json, the source of truth:
//
//   node packages/computer/scripts/gen-macos-policy.mjs
//
// test/unit/macos-policy.test.ts fails when the Swift file is out of date.

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const policyPath = join(here, "..", "assets", "macos-policy.json");
export const swiftPath = join(
  here,
  "..",
  "..",
  "..",
  "apps",
  "klein",
  "native",
  "klein-computer-mac",
  "Sources",
  "KleinComputerCore",
  "PolicyData.swift",
);

const swiftString = (value) => JSON.stringify(value);
const swiftList = (values, indent) =>
  values.length === 0 ? "[]" : `[\n${values.map((value) => `${indent}    ${swiftString(value)},`).join("\n")}\n${indent}]`;

/** The Swift source for a parsed policy. */
export function renderPolicySwift(policy) {
  const blocks = policy.hardBlocks
    .map(
      (block) => `        BlockRule(
            reason: ${swiftString(block.reason)},
            bundleIds: ${swiftList(block.bundleIds, "            ")},
            bundlePrefixes: ${swiftList(block.bundlePrefixes, "            ")},
            processNames: ${swiftList(block.processNames, "            ")}
        ),`,
    )
    .join("\n");
  const classes = Object.entries(policy.classes)
    .map(
      ([name, rule]) => `        ClassRule(
            appClass: ${swiftString(name)},
            bundleIds: ${swiftList(rule.bundleIds, "            ")},
            bundlePrefixes: ${swiftList(rule.bundlePrefixes, "            ")}
        ),`,
    )
    .join("\n");
  return `// Generated from packages/computer/assets/macos-policy.json by
// packages/computer/scripts/gen-macos-policy.mjs. Do not edit by hand.

enum PolicyData {
    static let hardBlocks: [BlockRule] = [
${blocks}
    ]

    static let classes: [ClassRule] = [
${classes}
    ]
}
`;
}

export async function generate() {
  const policy = JSON.parse(await readFile(policyPath, "utf8"));
  const source = renderPolicySwift(policy);
  await writeFile(swiftPath, source);
  return swiftPath;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(await generate());
}
