// Imported first by stack.test.ts: lib/config.ts requires PUBLIC_HOST at
// import time. The other settings a synth needs come from vitest.config.ts;
// the host stays out of there because several suites rely on it being unset.
process.env.PUBLIC_HOST ??= "vault.example.test";
