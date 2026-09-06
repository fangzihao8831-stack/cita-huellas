/** IPC works on Windows without relying on POSIX signal forwarding. */
if (process.env.CITA_MANAGED_CHILD === "1" && process.send !== undefined) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (process.listenerCount("SIGINT") > 0) {
      process.emit("SIGINT");
    } else {
      process.exit(130);
    }
  };
  process.on("message", (message: unknown) => {
    if (message === "CITA_SHUTDOWN") stop();
  });
  process.once("disconnect", stop);
  // Listening for parent messages must not keep a completed command alive.
  process.channel?.unref();
}
