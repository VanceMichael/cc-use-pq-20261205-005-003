import { readFileSync } from "node:fs";
import { createService } from "./http/service.js";
import { integer, text } from "./shared/values.js";

function main(): void {
  const database = text(process.env.DB_PATH ?? "./bay-devices.sqlite", "数据库路径");
  const config = text(process.env.ACCESS_FILE, "访问配置文件");
  const port = integer(Number(process.env.PORT ?? "8080"), "端口", 1, 65535);
  const address = process.env.HOST ?? "127.0.0.1";
  const server = createService({ database, credentials: JSON.parse(readFileSync(config, "utf-8")) });
  server.on("error", error => {
    console.error("启动失败", error.message);
    process.exitCode = 1;
    server.close();
  });
  server.listen(port, address, () => {
    console.log(`借还服务已在 ${address}:${port} 启动`);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => server.close());
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "启动失败");
  process.exitCode = 1;
}
