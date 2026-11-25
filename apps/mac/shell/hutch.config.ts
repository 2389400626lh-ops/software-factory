// @hutch cli=0.30.0 cottontail=0.7.3
// Pins for Hutch, Electrobun's toolchain manager. ../scripts/dev.ts and ../scripts/build.ts run
// it with HUTCH_HOME inside apps/mac/.hutch-home, so nothing is installed outside the repo.
export default {
  scripts: {
    dev: ["hutch", "electrobun", "dev"],
    build: ["hutch", "electrobun", "build", "--env=stable"],
  },
  electrobun: { version: "2.0.7" },
};
