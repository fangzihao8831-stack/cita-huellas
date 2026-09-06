import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { superviseChildShutdown } from "../../src/cli/child-shutdown.js";

it("requests cleanup over IPC and waits for child exit", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "--import",
    pathToFileURL(resolve("src/cli/command-shutdown.ts")).href,
    "--input-type=module", "-e",
    'const timer=setInterval(()=>{},1000); process.on("SIGINT",()=>{setTimeout(()=>{clearInterval(timer); process.send("cleaned");},50)}); process.send("ready");'],
  { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
    env: { ...process.env, CITA_MANAGED_CHILD: "1" } });
  const abort = new AbortController();
  superviseChildShutdown(child, abort.signal, 2000);
  try {
    await once(child, "message");
    const cleaned = once(child, "message");
    const closed = once(child, "close");
    abort.abort();
    expect(await cleaned).toEqual(["cleaned", undefined]);
    expect((await closed)[0]).toBe(0);
  } finally { child.kill(); }
});

it("terminates an owned worker that ignores the shutdown request", async () => {
  const child = spawn(process.execPath, ["-e", 'process.on("message",()=>{}); process.send("ready"); setInterval(()=>{},1000)'],
    { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  const abort = new AbortController();
  superviseChildShutdown(child, abort.signal, 100);
  try {
    await once(child, "message");
    const closed = once(child, "close");
    abort.abort();
    await closed;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  } finally { child.kill(); }
});

it("cleans up when the parent IPC connection disappears", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "--import",
    pathToFileURL(resolve("src/cli/command-shutdown.ts")).href,
    "--input-type=module", "-e",
    'const timer=setInterval(()=>{},1000); process.on("SIGINT",()=>{clearInterval(timer); console.log("cleaned");}); process.send("ready");'],
    { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
      env: { ...process.env, CITA_MANAGED_CHILD: "1" } });
  let output = "";
  child.stdout!.on("data", (data) => { output += data; });
  try {
    await once(child, "message");
    const closed = once(child, "exit");
    child.disconnect();
    expect((await closed)[0]).toBe(0);
    expect(output).toContain("cleaned");
  } finally { child.kill(); }
});

it("does not keep completed commands alive just to listen for shutdown", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", "--import",
    pathToFileURL(resolve("src/cli/command-shutdown.ts")).href, "-e", "console.log('done')"],
    { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
      env: { ...process.env, CITA_MANAGED_CHILD: "1" } });
  try { expect((await once(child, "close"))[0]).toBe(0); }
  finally { child.kill(); }
});
