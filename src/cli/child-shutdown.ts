import { spawn, type ChildProcess } from "node:child_process";

export function superviseChildShutdown(
  child: ChildProcess,
  signal: AbortSignal,
  timeoutMs = 30_000,
): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const force = () => {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    console.error("Shutdown timed out; terminating this command's process tree. Browser cleanup may be incomplete.");
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore",
      });
      killer.once("error", () => child.kill("SIGKILL"));
      killer.once("exit", (code) => { if (code !== 0) child.kill("SIGKILL"); });
    } else {
      child.kill("SIGKILL");
    }
  };
  const stop = () => {
    if (timer !== undefined || child.exitCode !== null || child.signalCode !== null) return;
    timer = setTimeout(force, timeoutMs);
    if (child.connected) child.send("CITA_SHUTDOWN", () => {
      // A disconnected or stuck child is handled by the shutdown deadline.
    });
  };
  const dispose = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  };
  child.once("close", dispose);
  child.once("exit", dispose);
  child.once("error", dispose);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
}
