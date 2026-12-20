#!/usr/bin/env node
// Validate the installed artifact without opening a repository or database.
import { checkCore, closeCores } from '../src/runtime/bridge.ts';
import { verifyArtifact } from '../src/runtime/artifact.ts';
try {
  verifyArtifact();
  checkCore();
  console.log(`TeamLink Rattle 1 · ${process.platform}-${process.arch}`);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  closeCores();
}
