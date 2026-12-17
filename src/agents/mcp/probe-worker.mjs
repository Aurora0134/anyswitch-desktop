import { readFileSync } from "node:fs";
import { runStdio } from "./probe.mjs";

// Only a status code crosses the job boundary. The host owns cancellation.
try {
  const payload = readFileSync(0, "ascii");
  const launch = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  await runStdio(launch, AbortSignal.timeout(30000));
  process.exitCode = 21;
} catch (error) {
  process.exitCode = error.reason === "invalid" ? 22 : 1;
}
