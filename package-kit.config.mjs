// Release, publish, packed-consumer check, and changelog rules for @maxvyshniakov/package-kit.
// Declarative verification steps and lane-check planning live in .lanefather.toml; CI runs scripts/verify.mjs.
export default {
  publish: {
    registry: "npm",
    access: "public",
  },
  packedConsumer: {
    types: false,
    probes: [
      ({ consumerDir, run, ok, fail }) => {
        const result = run("node_modules/.bin/screen-kit", ["--help"], { cwd: consumerDir });
        if (result.status === 0 && result.stdout.includes("screen-kit")) ok("node_modules/.bin/screen-kit runs");
        else fail(`node_modules/.bin/screen-kit --help exited ${result.status}:\n${result.stdout}${result.stderr}`);
      },
    ],
  },
  // A commit changing what the package ships adds a line under `## Unreleased`, or ends with `Changelog: none (<why>)`
  // (the commit-msg hook; AGENTS.md).
  changelog: { paths: ["src/**", "fonts/**", "package.json"] },
};
