import { describe, expect, it } from "vitest";
import { prepareAdsPowerReuseStartup } from "../../src/cli/adspower-reuse-startup.js";

describe("AdsPower reuse startup preparation", () => {
  it("runs the launcher before allowing a live start, using the supplied runtime directory", async () => {
    const calls: unknown[] = [];
    await prepareAdsPowerReuseStartup({
      command: "start", platform: "win32", scriptDirectory: "C:/release folder/dist/scripts",
      signal: new AbortController().signal,
      run: async (executable, args, signal) => {
        calls.push({ executable, args, aborted: signal.aborted });
        return { stdout: "ADSPOWER_REUSE_BRIDGE_READY\r\n", stderr: "" };
      },
    });
    expect(calls).toEqual([{
      executable: "powershell.exe", aborted: false,
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\release folder\\dist\\scripts\\start-adspower-reuse.ps1"],
    }]);
  });

  it("does not launch AdsPower for status or configuration commands", async () => {
    for (const command of ["status:live", "network:setup", "debug:on"] as const) {
      await prepareAdsPowerReuseStartup({
        command, platform: "win32", scriptDirectory: "C:/repo/scripts", signal: new AbortController().signal,
        run: async () => { throw new Error("UNEXPECTED_LAUNCH"); },
      });
    }
  });

  it("blocks startup with a readable restart hint without exposing raw helper output", async () => {
    await expect(prepareAdsPowerReuseStartup({
      command: "start", platform: "win32", scriptDirectory: "C:/repo/scripts", signal: new AbortController().signal,
      run: async () => { throw { stderr: "ADSPOWER_REUSE_RESTART_REQUIRED private-data" }; },
    })).rejects.toThrow("先关闭正在运行的 Profile，并退出 AdsPower（包括托盘）");
  });

  it("rejects missing readiness and observes cancellation before launch", async () => {
    const controller = new AbortController();
    const options = { command: "start" as const, platform: "win32" as const,
      scriptDirectory: "C:/repo/scripts", signal: controller.signal };
    await expect(prepareAdsPowerReuseStartup({ ...options,
      run: async () => ({ stdout: "", stderr: "" }),
    })).rejects.toThrow("AdsPower 复用通道准备失败");
    controller.abort();
    await expect(prepareAdsPowerReuseStartup({ ...options,
      run: async () => { throw new Error("UNEXPECTED_LAUNCH"); },
    })).rejects.toThrow();
  });
});
