import { readFile, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";

// Контейнерные настройки проверяются повторно внутри entrypoint, до приёма байтов.
// Это не заменяет проверку подписанного Compose и OCI digest установщиком.
export async function assertPreviewSandbox(): Promise<void> {
  const requireBoundary = (condition: boolean) => {
    if (!condition) throw new Error("Preview sandbox unavailable");
  };
  requireBoundary(process.platform === "linux" && process.getuid?.() === 1001 && process.getgid?.() === 65533);
  const status = await readFile("/proc/self/status", "utf8");
  requireBoundary(/^NoNewPrivs:\s+1$/m.test(status) && /^Seccomp:\s+2$/m.test(status));
  for (const field of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
    requireBoundary(new RegExp(`^${field}:\\s+0+$`, "m").test(status));
  }
  const value = async (name: string) => (await readFile(`/sys/fs/cgroup/${name}`, "utf8")).trim();
  const memory = Number(await value("memory.max"));
  const swap = await value("memory.swap.max");
  const pids = Number(await value("pids.max"));
  const [quota, period] = (await value("cpu.max")).split(" ").map(Number);
  requireBoundary(Number.isSafeInteger(memory) && memory > 0 && memory <= 268435456);
  requireBoundary(swap === "0");
  requireBoundary(Number.isSafeInteger(pids) && pids > 0 && pids <= 32);
  requireBoundary(quota > 0 && period > 0 && quota / period <= 1);
  // Ядро может создавать выключенные tunnel-интерфейсы даже при network=none.
  // Требуем отсутствие IPv4-маршрутов и любых IPv6-маршрутов вне loopback.
  const routes = (await readFile("/proc/net/route", "utf8")).trim().split("\n");
  const routes6 = (await readFile("/proc/net/ipv6_route", "utf8")).trim().split("\n");
  requireBoundary(routes.length === 1 && routes6.every(line => !line || line.trim().split(/\s+/).at(-1) === "lo"));
  const mounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n").map(line => line.split(" "));
  const root = mounts.find(fields => fields[4] === "/");
  requireBoundary(root?.[5]?.split(",").includes("ro") === true);
  const temporary = mounts.find(fields => fields[4] === "/tmp");
  const separator = temporary?.indexOf("-") ?? -1;
  requireBoundary(separator > 0 && temporary?.[separator + 1] === "tmpfs");
  const options = temporary?.[separator + 3]?.split(",") ?? [];
  const size = options.find(option => option.startsWith("size="))?.slice(5);
  // Linux mountinfo представляет tmpfs size в КиБ.
  requireBoundary(!!size && /^[0-9]+k$/.test(size) && Number(size.slice(0, -1)) <= 32768);
  for (const flag of ["noexec", "nosuid", "nodev"]) {
    requireBoundary(temporary?.[5]?.split(",").includes(flag) === true);
  }
  const ipc = await stat("/run/homecloud-preview");
  requireBoundary(ipc.isDirectory() && ipc.uid === 1001 && (ipc.mode & 0o777) === 0o700);
  const permitted = new Set(["PATH", "HOSTNAME", "HOME", "NODE_VERSION", "YARN_VERSION", "NODE_ENV", "LANG"]);
  // Node автоматически отключает io_uring при ограничениях контейнера.
  if (process.env.UV_USE_IO_URING === "0") permitted.add("UV_USE_IO_URING");
  requireBoundary(Object.keys(process.env).every(name => permitted.has(name)));
  // Никаких пользовательских mount, сокетов управления или секретных bind.
  requireBoundary(!mounts.some(fields => ["/storage", "/var/run/docker.sock", "/run/secrets", "/etc/homecloud"].some(
    path => fields[4] === path || fields[4]?.startsWith(`${path}/`),
  )));
  // Отказ per-decoder MAC не допускает небезопасного исполнения даже первого задания.
  const confinement = spawnSync("/app/native/preview-decoder", ["--check"], {
    stdio: "ignore", timeout: 1000, env: { PATH: "/usr/bin:/bin", LANG: "C" },
  });
  requireBoundary(confinement.status === 0 && !confinement.error);
}
