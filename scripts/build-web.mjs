import { spawnSync } from "node:child_process";

const config = spawnSync("docker", ["compose", "config", "--format", "json"], {
  encoding: "utf8",
});
if (config.status !== 0) {
  process.stderr.write(config.stderr || "Could not read Docker Compose configuration.\n");
  process.exit(config.status ?? 1);
}
const web = JSON.parse(config.stdout).services.web;
const args = ["buildx", "build", "--resource", "memory=8g", "--load", "--progress=quiet", "--tag", web.image];
for (const [key, value] of Object.entries(web.build.args ?? {})) {
  if (value !== null) args.push("--build-arg", `${key}=${value}`);
}
args.push(web.build.context);
const build = spawnSync("docker", args, { stdio: "inherit" });
if (build.error) throw build.error;
process.exit(build.status ?? 1);
